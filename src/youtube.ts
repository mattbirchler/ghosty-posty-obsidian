/** A YouTube video referenced by a link on its own line in a note. */
export interface YouTubeEmbed {
    videoId: string;
    /** Where playback starts, in seconds, when the link carried a timestamp. */
    start?: number;
}

/**
 * What YouTube says about a video. Ghost keeps this with the embed card and
 * uses the thumbnail to show the video in emails, where a player can't run.
 */
export interface YouTubeDetails {
    title?: string;
    author_name?: string;
    author_url?: string;
    width?: number;
    height?: number;
    thumbnail_url?: string;
    thumbnail_width?: number;
    thumbnail_height?: number;
    [key: string]: unknown;
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** Read a start time written as 90, 90s, 1m30s or 1h2m3s. */
function parseStart(raw: string | null): number | undefined {
    if (!raw) {
        return undefined;
    }
    if (/^\d+$/.test(raw)) {
        return Number(raw) || undefined;
    }
    const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(raw);
    if (!match) {
        return undefined;
    }
    const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
    return seconds || undefined;
}

/**
 * Recognise a link to a single YouTube video: watch, youtu.be, Shorts, live
 * and embed addresses. Channels, playlists and searches return null.
 */
export function parseYouTubeUrl(raw: string): YouTubeEmbed | null {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return null;
    }

    const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
    const parts = url.pathname.split('/').filter(Boolean);
    let id: string | null = null;
    if (host === 'youtu.be') {
        id = parts.length === 1 ? parts[0] : null;
    } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
        if (parts.length === 1 && parts[0] === 'watch') {
            id = url.searchParams.get('v');
        } else if (parts.length === 2 && ['shorts', 'live', 'embed'].includes(parts[0])) {
            id = parts[1];
        }
    }
    if (!id || !VIDEO_ID.test(id)) {
        return null;
    }

    const start = parseStart(url.searchParams.get('t') ?? url.searchParams.get('start'));
    return start ? { videoId: id, start } : { videoId: id };
}

/** The address a reader opens to watch the video on YouTube. */
export function youTubeWatchUrl(embed: YouTubeEmbed): string {
    return `https://www.youtube.com/watch?v=${embed.videoId}${embed.start ? `&t=${embed.start}s` : ''}`;
}

function youTubePlayerUrl(embed: YouTubeEmbed): string {
    return `https://www.youtube.com/embed/${embed.videoId}?feature=oembed${embed.start ? `&start=${embed.start}` : ''}`;
}

function escapeAttribute(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/** The player, written the way YouTube itself hands it to Ghost's editor. */
function youTubeIframe(embed: YouTubeEmbed, details?: YouTubeDetails): string {
    const width = details?.width && details.height ? details.width : 200;
    const height = details?.width && details.height ? details.height : 113;
    return `<iframe width="${width}" height="${height}" src="${escapeAttribute(youTubePlayerUrl(embed))}" frameborder="0" ` +
        'allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" ' +
        'referrerpolicy="strict-origin-when-cross-origin" allowfullscreen ' +
        `title="${escapeAttribute(details?.title || 'YouTube video')}"></iframe>`;
}

/**
 * The markup Ghost turns into an embed card when it imports HTML: its
 * importer looks for a figure that holds an iframe.
 */
export function youTubeCardHtml(embed: YouTubeEmbed): string {
    return `<figure class="kg-card kg-embed-card">${youTubeIframe(embed)}</figure>`;
}

/**
 * Swap each line that holds nothing but a YouTube link for an embed card.
 * Links inside a sentence, a list, a quote or a code block are left alone.
 */
export function embedYouTubeLinks(markdown: string, embeds: YouTubeEmbed[]): string {
    const out: string[] = [];
    let fence: string | null = null;

    for (const line of markdown.split('\n')) {
        const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
        if (fence) {
            if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length &&
                line.trim() === fenceMatch[1]) {
                fence = null;
            }
            out.push(line);
            continue;
        }
        if (fenceMatch) {
            fence = fenceMatch[1];
            out.push(line);
            continue;
        }

        const link = /^ {0,3}<?(https?:\/\/[^\s<>]+)>?\s*$/.exec(line);
        const embed = link ? parseYouTubeUrl(link[1]) : null;
        if (embed) {
            embeds.push(embed);
            // Blank lines on both sides keep the card out of any paragraph
            out.push('', youTubeCardHtml(embed), '');
        } else {
            out.push(line);
        }
    }

    return out.join('\n');
}

/**
 * Details to use when YouTube can't be asked: every video has a thumbnail at
 * a known address, which is all Ghost needs to show it in an email.
 */
export function fallbackYouTubeDetails(embed: YouTubeEmbed): YouTubeDetails {
    return {
        thumbnail_url: `https://i.ytimg.com/vi/${embed.videoId}/hqdefault.jpg`,
        thumbnail_width: 480,
        thumbnail_height: 360
    };
}

interface LexicalNode {
    type?: string;
    url?: string;
    children?: unknown;
    [key: string]: unknown;
}

/**
 * Fill in the embed cards of a saved post. Ghost's HTML import keeps only the
 * player, so a card arrives without the thumbnail that emails depend on. This
 * adds it, and points the card at the video's page instead of the bare player.
 *
 * `lexical` is the post body as Ghost stores it. Returns the updated body, or
 * null when there is nothing to change or the body can't be read.
 */
export function completeYouTubeCards(
    lexical: string,
    detailsFor: (embed: YouTubeEmbed) => YouTubeDetails | undefined
): string | null {
    let document: unknown;
    try {
        document = JSON.parse(lexical);
    } catch {
        return null;
    }

    let changed = false;
    const visit = (node: unknown): void => {
        if (typeof node !== 'object' || node === null) {
            return;
        }
        const card = node as LexicalNode;
        if (card.type === 'embed' && typeof card.url === 'string') {
            const embed = parseYouTubeUrl(card.url);
            const details = embed ? detailsFor(embed) : undefined;
            if (embed && details) {
                card.url = youTubeWatchUrl(embed);
                card.embedType = 'video';
                card.html = youTubeIframe(embed, details);
                card.metadata = { ...details, type: 'video', html: card.html };
                changed = true;
            }
        }
        if (Array.isArray(card.children)) {
            card.children.forEach(visit);
        }
    };
    visit((document as { root?: unknown } | null)?.root);

    return changed ? JSON.stringify(document) : null;
}

/**
 * Turn YouTube embed cards in a post's HTML back into plain links, so a post
 * pulled from Ghost reads the way it was written and embeds again next time.
 */
export function youTubeCardsToLinks(html: string): string {
    return html.replace(
        /<figure\b[^>]*\bkg-embed-card\b[^>]*>\s*<iframe\b[^>]*\bsrc="([^"]+)"[^>]*>\s*<\/iframe>\s*<\/figure>/g,
        (match: string, src: string) => {
            const embed = parseYouTubeUrl(src.replace(/&amp;/g, '&'));
            return embed ? `<p>${youTubeWatchUrl(embed)}</p>` : match;
        }
    );
}
