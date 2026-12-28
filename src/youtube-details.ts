import { requestUrl } from 'obsidian';
import { fallbackYouTubeDetails, YouTubeDetails, YouTubeEmbed, youTubeWatchUrl } from './youtube';

/**
 * Ask YouTube for a video's title, size and thumbnail (the same lookup
 * Ghost's editor makes when a link is pasted in). If YouTube can't be
 * reached, or won't describe the video, the thumbnail's known address is
 * used so the video can still be shown in emails.
 */
export async function fetchYouTubeDetails(embed: YouTubeEmbed): Promise<YouTubeDetails> {
    const fallback = fallbackYouTubeDetails(embed);
    try {
        const response = await requestUrl({
            url: `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(youTubeWatchUrl(embed))}`,
            throw: false
        });
        if (response.status !== 200) {
            return fallback;
        }
        const details = response.json as YouTubeDetails | null;
        if (typeof details !== 'object' || details === null) {
            return fallback;
        }
        const usable = typeof details.thumbnail_url === 'string' &&
            Number(details.thumbnail_width) > 0 && Number(details.thumbnail_height) > 0;
        return usable ? details : { ...details, ...fallback };
    } catch {
        return fallback;
    }
}
