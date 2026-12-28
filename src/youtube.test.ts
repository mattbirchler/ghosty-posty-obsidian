import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertMarkdownToHtml } from './markdown-converter';
import {
    completeYouTubeCards,
    fallbackYouTubeDetails,
    parseYouTubeUrl,
    youTubeCardsToLinks,
    youTubeWatchUrl
} from './youtube';

const ID = 'vOvQCPLkPt4';

test('recognises the common YouTube video addresses', () => {
    for (const url of [
        `https://www.youtube.com/watch?v=${ID}`,
        `https://youtube.com/watch?v=${ID}&feature=shared`,
        `https://m.youtube.com/watch?v=${ID}`,
        `https://youtu.be/${ID}?si=abc123`,
        `https://www.youtube.com/shorts/${ID}`,
        `https://www.youtube.com/live/${ID}`,
        `https://www.youtube.com/embed/${ID}?feature=oembed`
    ]) {
        assert.equal(parseYouTubeUrl(url)?.videoId, ID, url);
    }
});

test('ignores links that are not a single video', () => {
    for (const url of [
        'https://www.youtube.com/@mkbhd',
        'https://www.youtube.com/playlist?list=PL123',
        'https://www.youtube.com/watch?v=short',
        `https://notyoutube.com/watch?v=${ID}`,
        `https://example.com/?u=https://youtu.be/${ID}`,
        'not a url'
    ]) {
        assert.equal(parseYouTubeUrl(url), null, url);
    }
});

test('reads a start time in seconds or in h/m/s form', () => {
    assert.equal(parseYouTubeUrl(`https://youtu.be/${ID}?t=90`)?.start, 90);
    assert.equal(parseYouTubeUrl(`https://www.youtube.com/watch?v=${ID}&t=1m30s`)?.start, 90);
    assert.equal(parseYouTubeUrl(`https://www.youtube.com/watch?v=${ID}&t=1h2m3s`)?.start, 3723);
    assert.equal(parseYouTubeUrl(`https://www.youtube.com/watch?v=${ID}`)?.start, undefined);
});

test('a YouTube link on its own line becomes an embed card', () => {
    const md = `Watch this.\n\nhttps://www.youtube.com/watch?v=${ID}\n\nAfter.`;
    const { html, youTubeEmbeds } = convertMarkdownToHtml(md);
    assert.deepEqual(youTubeEmbeds, [{ videoId: ID }]);
    assert.match(html, new RegExp(`<figure class="kg-card kg-embed-card"><iframe[^>]+src="https://www\\.youtube\\.com/embed/${ID}\\?feature=oembed"`));
    assert.ok(!html.includes('watch?v='), 'the plain link should be gone');
    assert.match(html, /<p>Watch this\.<\/p>/);
    assert.match(html, /<p>After\.<\/p>/);
});

test('the card stands apart even without blank lines around the link', () => {
    const { html } = convertMarkdownToHtml(`Before.\nhttps://youtu.be/${ID}\nAfter.`);
    assert.match(html, /<p>Before\.<\/p>\s*<figure/);
    assert.match(html, /<\/figure>\s*<p>After\.<\/p>/);
});

test('angle brackets around the link and a start time are handled', () => {
    const { html, youTubeEmbeds } = convertMarkdownToHtml(`<https://youtu.be/${ID}?t=42>`);
    assert.deepEqual(youTubeEmbeds, [{ videoId: ID, start: 42 }]);
    assert.match(html, /feature=oembed&amp;start=42"/);
});

test('YouTube links inside text, lists, quotes and code stay as they are', () => {
    const url = `https://www.youtube.com/watch?v=${ID}`;
    const md = [
        `See ${url} for more.`,
        '',
        `- ${url}`,
        '',
        `> ${url}`,
        '',
        '```',
        url,
        '```',
        '',
        `[a video](${url})`
    ].join('\n');
    const { html, youTubeEmbeds } = convertMarkdownToHtml(md);
    assert.equal(youTubeEmbeds.length, 0);
    assert.ok(!html.includes('<iframe'));
});

test('other links on their own line are not embedded', () => {
    const { html, youTubeEmbeds } = convertMarkdownToHtml('https://example.com/watch?v=abc');
    assert.equal(youTubeEmbeds.length, 0);
    assert.ok(!html.includes('<iframe'));
});

// The body Ghost builds from the card markup: a player and nothing else.
function importedBody(url: string): string {
    return JSON.stringify({
        root: {
            type: 'root',
            children: [
                { type: 'paragraph', children: [{ type: 'extended-text', text: 'Before' }] },
                { type: 'embed', version: 1, url, embedType: '', html: '<iframe></iframe>', metadata: {}, caption: 'Kept' }
            ]
        }
    });
}

test('completes an imported card with what emails need', () => {
    const details = { title: 'A "great" video', width: 200, height: 113, thumbnail_url: 'https://i.ytimg.com/vi/x/hq.jpg', thumbnail_width: 480, thumbnail_height: 360 };
    const result = completeYouTubeCards(importedBody(`https://www.youtube.com/embed/${ID}?feature=oembed&start=42`), () => details);
    assert.ok(result);
    const card = JSON.parse(result).root.children[1];
    assert.equal(card.embedType, 'video');
    assert.equal(card.url, `https://www.youtube.com/watch?v=${ID}&t=42s`);
    assert.equal(card.metadata.thumbnail_url, details.thumbnail_url);
    assert.equal(card.metadata.thumbnail_width, 480);
    assert.match(card.html, /title="A &quot;great&quot; video"/);
    assert.match(card.html, /start=42/);
    assert.equal(card.caption, 'Kept');
});

test('leaves a body alone when there is nothing to complete', () => {
    assert.equal(completeYouTubeCards(importedBody('https://player.vimeo.com/video/1'), () => ({})), null);
    assert.equal(completeYouTubeCards(importedBody(`https://youtu.be/${ID}`), () => undefined), null);
    assert.equal(completeYouTubeCards('not json', () => ({})), null);
    assert.equal(completeYouTubeCards('null', () => ({})), null);
});

test('fallback details carry a thumbnail with a size', () => {
    const details = fallbackYouTubeDetails({ videoId: ID });
    assert.equal(details.thumbnail_url, `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`);
    assert.ok(details.thumbnail_width && details.thumbnail_height);
});

test('a card pulled back from Ghost becomes a plain link again', () => {
    const html = `<p>Before</p><figure class="kg-card kg-embed-card"><iframe width="200" height="113" src="https://www.youtube.com/embed/${ID}?feature=oembed&amp;start=42" allowfullscreen></iframe></figure><p>After</p>`;
    assert.equal(
        youTubeCardsToLinks(html),
        `<p>Before</p><p>${youTubeWatchUrl({ videoId: ID, start: 42 })}</p><p>After</p>`
    );
    const vimeo = '<figure class="kg-card kg-embed-card"><iframe src="https://player.vimeo.com/video/1"></iframe></figure>';
    assert.equal(youTubeCardsToLinks(vimeo), vimeo);
});
