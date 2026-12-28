import { Modal, setIcon, TFile } from 'obsidian';
import type GhostyPostyPlugin from './main';
import {
    DeliveryMode,
    GhostNewsletter,
    GhostPost,
    GhostPostPatch,
    GhostPostPayload,
    GhostPostResult,
    PostMetadata,
    PostStatus,
    ServerPostStatus
} from './types';
import { GhostAPI, PostResult, PublishOptions } from './ghost-api';
import { ConversionResult, removeImages, renderVideos, replaceImageUrls } from './markdown-converter';
import { ImageList } from './image-list';
import { completeYouTubeCards, YouTubeDetails, YouTubeEmbed } from './youtube';
import { fetchYouTubeDetails } from './youtube-details';
import { TagInput } from './tag-input';
import {
    EXCERPT_MAX_LENGTH,
    FEATURE_ALT_MAX_LENGTH,
    FormValues,
    canEmail,
    formatPeople,
    formatWhen,
    initialFormValues,
    publishButtonLabel,
    publishSummary,
    statusChoices
} from './publish-logic';

/** What the modal hands back after a successful save. */
export interface PublishResult {
    post: GhostPostResult;
    /** Status on Ghost before this save; undefined for a new post. */
    previousStatus?: ServerPostStatus;
    emailed: boolean;
    recipients?: number;
    /** The values the user confirmed, for writing back to frontmatter. */
    values: FormValues;
}

const SERVER_STATUS_BADGES: Record<ServerPostStatus, string> = {
    draft: 'Draft on Ghost',
    published: 'Published on Ghost',
    scheduled: 'Scheduled on Ghost',
    sent: 'Emailed'
};

export class PublishModal extends Modal {
    private readonly api: GhostAPI;
    private readonly isUpdate: boolean;

    /** The post as it is on Ghost right now (update mode only). */
    private serverPost: GhostPostResult | undefined;
    /** The post changed on Ghost since this note last saw it. */
    private conflict = false;

    private values!: FormValues;
    private deliveryMode: DeliveryMode = 'post';
    private newsletters: GhostNewsletter[] = [];
    private selectedNewsletterSlug = '';

    private images!: ImageList;
    private tagInput: TagInput | null = null;

    private busy = false;
    /** The user has already confirmed the email for the current choices. */
    private emailConfirmed = false;
    private uploadFailed = false;

    // UI elements
    private mainEl!: HTMLElement;
    private confirmEl!: HTMLElement;
    private formEl: HTMLElement | null = null;
    private scheduleEl: HTMLElement | null = null;
    private deliveryEl: HTMLElement | null = null;
    private segmentButtons = new Map<PostStatus, HTMLButtonElement>();
    private imageProblemEl: HTMLElement | null = null;
    private progressEl: HTMLElement | null = null;
    private progressBarEl: HTMLElement | null = null;
    private progressTextEl: HTMLElement | null = null;
    private errorEl: HTMLElement | null = null;
    private summaryEl: HTMLElement | null = null;
    private slugButton: HTMLButtonElement | null = null;
    private primaryButton: HTMLButtonElement | null = null;
    private cancelButton: HTMLButtonElement | null = null;

    constructor(
        private plugin: GhostyPostyPlugin,
        private sourceFile: TFile,
        private metadata: PostMetadata,
        private conversionResult: ConversionResult,
        private onSuccess: (result: PublishResult) => void,
        private onSyncRequested: () => void
    ) {
        super(plugin.app);
        this.api = plugin.createApi();
        this.isUpdate = metadata.existing !== undefined;
    }

    onOpen() {
        this.modalEl.addClass('ghosty-posty-publish');
        const { contentEl } = this;
        contentEl.empty();
        contentEl.addClass('ghosty-posty-modal');

        this.mainEl = contentEl.createDiv();
        this.confirmEl = contentEl.createDiv({ cls: 'ghosty-posty-confirm' });
        this.confirmEl.hide();

        if (this.isUpdate) {
            void this.loadServerPost();
        } else {
            this.renderForm();
        }
    }

    onClose() {
        this.contentEl.empty();
    }

    // ------------------------------------------------------------------
    // Loading the post from Ghost (update mode)
    // ------------------------------------------------------------------

    /**
     * Fetch the post before showing the form, so the form starts from what is
     * actually on Ghost (most importantly its status) and a conflict with web
     * edits is visible before anything is sent.
     */
    private async loadServerPost(): Promise<void> {
        const existing = this.metadata.existing;
        if (!existing) {
            return;
        }

        this.mainEl.empty();
        this.renderHeader('Update on Ghost');
        this.mainEl.createDiv({ cls: 'ghosty-posty-loading', text: 'Checking the post on Ghost...' });

        const result = await this.api.getPost(existing.id);
        if (!this.mainEl.isConnected) {
            return; // modal was closed while loading
        }

        if (!result.success) {
            this.renderLoadError(result.error, result.status === 404);
            return;
        }

        this.serverPost = result.post;
        this.conflict = existing.updatedAt !== undefined && existing.updatedAt !== result.post.updated_at;
        this.renderForm();
    }

    private renderLoadError(error: string, notFound: boolean): void {
        this.mainEl.empty();
        this.renderHeader('Update on Ghost');

        const callout = this.mainEl.createDiv({ cls: 'ghosty-posty-callout is-error' });
        if (notFound) {
            callout.createDiv({ text: 'This post no longer exists on Ghost.' });
            callout.createDiv({
                cls: 'ghosty-posty-callout-detail',
                text: 'To publish this note as a new post, remove ghost_id from its properties and try again.'
            });
        } else {
            callout.createDiv({ text: 'Could not load this post from Ghost.' });
            callout.createDiv({ cls: 'ghosty-posty-callout-detail', text: error });
        }

        const footer = this.mainEl.createDiv({ cls: 'ghosty-posty-buttons' });
        footer.createEl('button', { text: 'Close' }).addEventListener('click', () => this.close());
        if (!notFound) {
            const retry = footer.createEl('button', { text: 'Try again', cls: 'mod-cta' });
            retry.addEventListener('click', () => {
                void this.loadServerPost();
            });
        }
    }

    // ------------------------------------------------------------------
    // The form
    // ------------------------------------------------------------------

    private renderHeader(title: string): void {
        const header = this.mainEl.createDiv({ cls: 'ghosty-posty-header' });
        header.createEl('h2', { text: title, attr: { tabindex: '-1' } });

        const badges = header.createDiv({ cls: 'ghosty-posty-badges' });
        if (this.serverPost) {
            badges.createSpan({
                cls: `ghosty-posty-badge is-${this.serverPost.status}`,
                text: SERVER_STATUS_BADGES[this.serverPost.status] ?? 'On Ghost'
            });
        } else if (!this.isUpdate) {
            badges.createSpan({ cls: 'ghosty-posty-badge is-new', text: 'New post' });
        }
        if (this.conflict) {
            badges.createSpan({ cls: 'ghosty-posty-badge is-warning', text: 'Changed on Ghost' });
        }
    }

    private renderForm(): void {
        this.values = initialFormValues(this.metadata, this.serverPost, new Date());
        this.images = new ImageList(
            this.app,
            this.sourceFile,
            this.plugin.imageMemory,
            this.conversionResult.featuredImage,
            this.conversionResult.images,
            this.conversionResult.videos
        );

        this.mainEl.empty();
        this.renderHeader(this.isUpdate ? 'Update on Ghost' : 'Publish to Ghost');

        if (this.conflict && this.serverPost) {
            this.renderConflict(this.serverPost);
        }

        if (this.conversionResult.warnings.length > 0) {
            const warnings = this.mainEl.createDiv({ cls: 'ghosty-posty-callout is-warning' });
            for (const warning of this.conversionResult.warnings) {
                warnings.createDiv({ text: warning });
            }
        }

        const form = this.mainEl.createDiv({ cls: 'ghosty-posty-form' });
        this.formEl = form;

        const title = form.createDiv({ cls: 'ghosty-posty-title' });
        const titleInput = title.createEl('textarea', {
            attr: { rows: '1', 'aria-label': 'Title', placeholder: 'Post title' }
        });
        setIcon(title.createSpan(), 'pencil');
        titleInput.value = this.values.title;
        titleInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && !event.isComposing) {
                event.preventDefault();
            }
        });
        titleInput.addEventListener('input', () => {
            // Keep a single-line Ghost title even when pasting multiline text.
            if (titleInput.value.includes('\n')) {
                titleInput.value = titleInput.value.replace(/\n+/g, ' ');
            }
            this.values.title = titleInput.value;
        });

        const excerptField = form.createDiv({ cls: 'ghosty-posty-excerpt' });
        const addExcerpt = this.iconButton(excerptField, 'plus', 'Add excerpt');
        const excerptInput = excerptField.createEl('textarea', {
            attr: { rows: '1', 'aria-label': 'Excerpt', placeholder: 'Add a short preview for this post' }
        });
        excerptInput.value = this.values.excerpt;
        addExcerpt.toggleClass('is-hidden', !!excerptInput.value);
        excerptInput.toggleClass('is-hidden', !excerptInput.value);
        addExcerpt.addEventListener('click', () => {
            addExcerpt.addClass('is-hidden');
            excerptInput.removeClass('is-hidden');
            excerptInput.focus();
        });
        const excerptCount = excerptField.createDiv({ cls: 'ghosty-posty-count' });
        const paintExcerptCount = () => {
            const length = this.values.excerpt.trim().length;
            excerptCount.setText(length > 0 ? `${length} / ${EXCERPT_MAX_LENGTH}` : '');
            excerptCount.toggleClass('is-error', length > EXCERPT_MAX_LENGTH);
        };
        excerptInput.addEventListener('input', () => {
            this.values.excerpt = excerptInput.value;
            paintExcerptCount();
        });
        paintExcerptCount();

        // Tags
        this.tagInput = new TagInput(
            this.app,
            form,
            this.values.tags,
            () => this.plugin.siteCache.tags,
            'ghosty-posty-tags-input'
        );

        // Draft / publish / schedule
        const choices = statusChoices(this.serverPost?.status);
        this.segmentButtons.clear();
        if (choices.length > 0) {
            const segment = form.createDiv({
                cls: 'ghosty-posty-segment',
                attr: { role: 'group', 'aria-label': 'What to do with this post' }
            });
            const icons = { draft: 'file-text', published: 'clock', scheduled: 'calendar-days' };
            for (const choice of choices) {
                const button = this.iconButton(segment, icons[choice.value], choice.label);
                button.addEventListener('click', () => this.setStatus(choice.value));
                this.segmentButtons.set(choice.value, button);
            }
        }

        // Schedule date (only shown when scheduling)
        this.scheduleEl = form.createDiv({ cls: 'ghosty-posty-schedule-picker' });
        const dateLabel = this.scheduleEl.createEl('label', { text: 'Local time' });
        const date = dateLabel.createEl('input', { type: 'datetime-local' });
        date.value = this.values.scheduledAt;
        date.addEventListener('input', () => {
            this.values.scheduledAt = date.value;
            this.refreshPrimary();
        });

        const options = form.createDiv({ cls: 'ghosty-posty-options' });
        const audiences: Record<string, string> = {
            public: 'Everyone', members: 'Members only', paid: 'Paid members only'
        };
        if (this.values.visibility === 'tiers') {
            audiences.tiers = 'Specific tiers (set on Ghost)';
        }
        this.picker(options, 'globe', 'Audience', audiences, this.values.visibility, (value) => {
            this.values.visibility = value as FormValues['visibility'];
        });

        const featured = this.iconButton(options, 'star', 'Featured');
        featured.setAttribute('aria-pressed', String(this.values.featured));
        featured.title = 'Highlight this post on your site';
        featured.addEventListener('click', () => {
            this.values.featured = !this.values.featured;
            featured.setAttribute('aria-pressed', String(this.values.featured));
        });

        // Email delivery. Starts from the cached newsletter list so the row
        // doesn't pop in late, then refreshes in the background.
        this.deliveryEl = options.createDiv({ cls: 'ghosty-posty-delivery' });
        this.setNewsletters(this.plugin.siteCache.newsletters);
        void this.plugin.refreshNewsletters().then((fresh) => {
            if (this.mainEl.isConnected && !this.busy && JSON.stringify(fresh) !== JSON.stringify(this.newsletters)) {
                this.setNewsletters(fresh);
            }
        });
        void this.plugin.refreshTags();

        const slugField = form.createEl('label', { cls: 'ghosty-posty-slug is-hidden', text: 'URL slug' });
        const slug = slugField.createEl('input', { type: 'text', placeholder: 'Generate from title' });
        slug.value = this.values.slug;
        slug.addEventListener('input', () => { this.values.slug = slug.value.trim(); });
        if (this.isUpdate) {
            slugField.createSpan({ text: 'Changing this changes the address of the post.' });
        }

        // Images
        if (this.images.count > 0) {
            const imagesEl = this.mainEl.createDiv({ cls: 'ghosty-posty-images' });
            this.images.render(imagesEl);
        }
        this.imageProblemEl = this.mainEl.createDiv();

        // Progress and errors
        this.progressEl = this.mainEl.createDiv({ cls: 'ghosty-posty-progress' });
        this.progressTextEl = this.progressEl.createDiv({ cls: 'ghosty-posty-progress-text' });
        this.progressBarEl = this.progressEl
            .createDiv({ cls: 'ghosty-posty-progress-track' })
            .createDiv({ cls: 'ghosty-posty-progress-bar' });
        this.progressEl.hide();

        this.errorEl = this.mainEl.createDiv({ cls: 'ghosty-posty-callout is-error', attr: { role: 'alert' } });
        this.errorEl.hide();

        // Buttons
        const footer = this.mainEl.createDiv({ cls: 'ghosty-posty-buttons' });
        this.summaryEl = footer.createDiv({ cls: 'ghosty-posty-summary', attr: { id: 'ghosty-posty-summary' } });
        const slugButton = this.iconButton(footer, 'link', 'URL slug');
        this.slugButton = slugButton;
        slugButton.addClass('ghosty-posty-slug-button');
        slugButton.setAttribute('aria-expanded', 'false');
        slugButton.addEventListener('click', () => {
            const open = !slugField.classList.toggle('is-hidden');
            slugButton.setAttribute('aria-expanded', String(open));
            if (open) {
                slug.focus();
            }
        });
        this.cancelButton = footer.createEl('button', { text: 'Cancel' });
        this.cancelButton.addEventListener('click', () => this.close());
        this.primaryButton = footer.createEl('button', {
            cls: 'mod-cta', attr: { 'aria-describedby': 'ghosty-posty-summary' }
        });
        this.primaryButton.addEventListener('click', () => this.onPrimary());

        // Obsidian selects the first editable field on open. Start in review mode
        // so a keystroke cannot replace the entire headline.
        queueMicrotask(() => {
            if (titleInput.ownerDocument.activeElement === titleInput) {
                this.mainEl.querySelector('h2')?.focus({ preventScroll: true });
            }
        });
        this.setStatus(this.values.status);
        this.renderImageProblems();
    }

    private iconButton(parent: HTMLElement, icon: string, text: string): HTMLButtonElement {
        const button = parent.createEl('button', { attr: { type: 'button' } });
        setIcon(button.createSpan(), icon);
        button.createSpan({ text });
        return button;
    }

    /** Keep native keyboard and mobile menus while sizing each control to its current value. */
    private picker(
        parent: HTMLElement,
        icon: string,
        label: string,
        options: Record<string, string>,
        value: string,
        onChange: (value: string) => void
    ): void {
        const wrap = parent.createDiv({ cls: 'ghosty-posty-picker' });
        setIcon(wrap.createSpan(), icon);
        const selected = wrap.createSpan({ text: options[value] });
        setIcon(wrap.createSpan(), 'chevron-down');
        const select = wrap.createEl('select', { attr: { 'aria-label': label } });
        for (const [key, text] of Object.entries(options)) {
            select.createEl('option', { text, value: key });
        }
        select.value = value;
        select.addEventListener('change', () => {
            selected.setText(options[select.value]);
            onChange(select.value);
        });
    }

    private renderConflict(serverPost: GhostPostResult): void {
        const callout = this.mainEl.createDiv({ cls: 'ghosty-posty-callout is-error' });
        const when = formatWhen(serverPost.updated_at);
        callout.createDiv({
            text: `This post was edited on Ghost${when ? ` on ${when}` : ''}, after you last published or synced this note.`
        });
        callout.createDiv({
            cls: 'ghosty-posty-callout-detail',
            text: 'Updating from this note replaces those edits.'
        });
        const syncButton = callout.createEl('button', { text: 'Sync from Ghost first' });
        syncButton.addEventListener('click', () => {
            this.close();
            this.onSyncRequested();
        });
    }

    private setStatus(status: PostStatus): void {
        this.values.status = status;
        this.emailConfirmed = false;
        for (const [value, button] of this.segmentButtons) {
            button.toggleClass('is-active', value === status);
            button.setAttribute('aria-pressed', String(value === status));
        }
        this.scheduleEl?.toggleClass('is-hidden', status !== 'scheduled');
        this.refreshDelivery();
        this.refreshPrimary();
    }

    // ------------------------------------------------------------------
    // Email delivery
    // ------------------------------------------------------------------

    private get selectedNewsletter(): GhostNewsletter | undefined {
        return this.newsletters.find((n) => n.slug === this.selectedNewsletterSlug);
    }

    /** Subscriber count of the chosen newsletter, when Ghost reports it. */
    private get recipients(): number | undefined {
        return this.selectedNewsletter?.count?.active_members;
    }

    private get willEmail(): boolean {
        return this.deliveryMode !== 'post' &&
            this.selectedNewsletter !== undefined &&
            canEmail(this.serverPost?.status, this.values.status);
    }

    private setNewsletters(newsletters: GhostNewsletter[]): void {
        this.newsletters = newsletters;
        if (!this.selectedNewsletter) {
            this.selectedNewsletterSlug = newsletters[0]?.slug ?? '';
        }
        this.renderDelivery();
        this.refreshPrimary();
    }

    private renderDelivery(): void {
        const el = this.deliveryEl;
        if (!el) {
            return;
        }
        el.empty();
        if (this.newsletters.length === 0) {
            this.deliveryMode = 'post';
            this.refreshDelivery();
            return;
        }

        this.picker(el, 'mail', 'Email', {
            post: 'Do not email',
            post_and_newsletter: 'Publish and email',
            newsletter_only: 'Email only'
        }, this.deliveryMode, (value) => {
            this.deliveryMode = value as DeliveryMode;
            this.emailConfirmed = false;
            this.refreshDelivery();
            this.refreshPrimary();
        });

        const newsletter = el.createDiv({ cls: 'ghosty-posty-newsletter' });
        newsletter.createSpan({ text: 'Newsletter' });
        if (this.newsletters.length > 1) {
            const options = Object.fromEntries(this.newsletters.map((n) => [n.slug, n.name]));
            this.picker(newsletter, 'mail', 'Newsletter', options, this.selectedNewsletterSlug, (slug) => {
                this.selectedNewsletterSlug = slug;
                this.emailConfirmed = false;
                this.refreshPrimary();
            });
        } else {
            newsletter.createSpan({ text: this.newsletters[0].name });
        }
        this.refreshDelivery();
    }

    /** Email is only on offer when the post is about to go out for the first time. */
    private refreshDelivery(): void {
        const available = this.newsletters.length > 0 && canEmail(this.serverPost?.status, this.values.status);
        this.deliveryEl?.toggleClass('is-hidden', !available);
        this.deliveryEl?.querySelector('.ghosty-posty-newsletter')?.toggleClass('is-hidden', !this.willEmail);
    }

    // ------------------------------------------------------------------
    // Buttons, progress and errors
    // ------------------------------------------------------------------

    private refreshPrimary(): void {
        const button = this.primaryButton;
        if (!button) {
            return;
        }

        const state = {
            serverStatus: this.serverPost?.status,
            status: this.values.status,
            scheduledAt: this.values.scheduledAt,
            delivery: this.willEmail ? this.deliveryMode : 'post',
            recipients: this.recipients,
            conflict: this.conflict
        };
        this.summaryEl?.setText(publishSummary(state));

        if (this.busy) {
            button.setText(this.isUpdate ? 'Updating...' : 'Publishing...');
        } else if (this.uploadFailed && this.images.hasFailed) {
            button.setText('Retry upload');
        } else {
            button.setText(publishButtonLabel(state));
        }

        // Overwriting web edits is destructive, so the button looks the part
        button.toggleClass('mod-warning', this.conflict && !this.busy);
        button.toggleClass('mod-cta', !this.conflict || this.busy);
        button.disabled = this.busy || this.images.hasBlockers;
    }

    /**
     * Explain any image that blocks publishing (not in the vault, or failed
     * to upload) and offer to publish without it.
     */
    private renderImageProblems(): void {
        const el = this.imageProblemEl;
        if (!el) {
            return;
        }
        el.empty();

        const problems = this.images.problems;
        if (problems.length > 0) {
            const callout = el.createDiv({ cls: 'ghosty-posty-callout is-error' });
            const one = problems.length === 1;
            const namesOf = (state: string) => problems.filter((p) => p.state === state).map((p) => p.name);

            const missing = namesOf('missing');
            if (missing.length > 0) {
                callout.createDiv({ text: `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in your vault.` });
            }
            const unsupported = namesOf('unsupported');
            if (unsupported.length > 0) {
                callout.createDiv({
                    text: `${unsupported.join(', ')} ${unsupported.length === 1 ? 'is in a video format' : 'are in video formats'} Ghost does not accept. Convert to MP4 to include ${unsupported.length === 1 ? 'it' : 'them'}.`
                });
            }
            const failed = namesOf('failed');
            if (failed.length > 0) {
                callout.createDiv({ text: `${failed.join(', ')} could not be uploaded.` });
                callout.createDiv({
                    cls: 'ghosty-posty-callout-detail',
                    text: `${problems.find((p) => p.error)?.error ?? ''} The files that finished are kept, so a retry only sends what failed.`.trim()
                });
            }
            if (missing.length > 0 || unsupported.length > 0) {
                callout.createDiv({
                    cls: 'ghosty-posty-callout-detail',
                    text: `Fix the note and reopen this window, or publish without ${one ? 'it' : 'them'}.`
                });
            }

            const skipButton = callout.createEl('button', { text: `Publish without ${one ? 'it' : 'them'}` });
            skipButton.addEventListener('click', () => {
                this.images.skipProblems();
                this.uploadFailed = false;
                this.renderImageProblems();
            });
        }

        this.refreshPrimary();
    }

    private setBusy(busy: boolean): void {
        this.busy = busy;
        if (this.formEl) {
            this.formEl.toggleClass('is-busy', busy);
            this.formEl.inert = busy;
        }
        if (this.imageProblemEl) {
            this.imageProblemEl.inert = busy;
        }
        if (this.slugButton) {
            this.slugButton.disabled = busy;
        }
        if (this.cancelButton) {
            this.cancelButton.disabled = busy;
        }
        if (!busy) {
            this.progressEl?.hide();
        }
        this.refreshPrimary();
    }

    private setProgress(text: string, fraction: number): void {
        this.progressEl?.show();
        this.progressTextEl?.setText(text);
        if (this.progressBarEl) {
            this.progressBarEl.style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
        }
    }

    private showError(message: string): void {
        if (this.errorEl) {
            this.errorEl.setText(message);
            this.errorEl.show();
        }
    }

    private clearError(): void {
        this.errorEl?.hide();
    }

    // ------------------------------------------------------------------
    // Publishing
    // ------------------------------------------------------------------

    private onPrimary(): void {
        this.clearError();
        this.values.tags = this.tagInput?.getTags() ?? this.values.tags;

        if (this.values.title.trim() === '') {
            this.showError('Add a title before publishing.');
            return;
        }
        if (this.values.excerpt.trim().length > EXCERPT_MAX_LENGTH) {
            this.showError(`The excerpt is too long. Ghost allows up to ${EXCERPT_MAX_LENGTH} characters.`);
            return;
        }
        if (this.values.status === 'scheduled') {
            const when = new Date(this.values.scheduledAt);
            if (isNaN(when.getTime())) {
                this.showError('Choose a date and time to schedule this post.');
                return;
            }
            if (when <= new Date()) {
                this.showError('The scheduled time has already passed. Choose a time in the future, or publish now.');
                return;
            }
        }

        // An email can't be recalled, so it always gets a second look.
        if (this.willEmail && !this.emailConfirmed) {
            this.showConfirm();
            return;
        }

        void this.publish();
    }

    /**
     * Swap the form for a confirmation that spells out who gets the email.
     */
    private showConfirm(): void {
        const newsletter = this.selectedNewsletter;
        if (!newsletter) {
            return;
        }
        const people = formatPeople(this.recipients);
        const emailOnly = this.deliveryMode === 'newsletter_only';
        const scheduled = this.values.status === 'scheduled';
        const when = scheduled ? formatWhen(this.values.scheduledAt) : '';
        const title = this.values.title.trim();

        const el = this.confirmEl;
        el.empty();
        el.createEl('h2', {
            text: this.recipients === undefined ? 'Send this by email?' : `Send this to ${people}?`
        });

        let summary: string;
        if (emailOnly) {
            summary = scheduled
                ? `"${title}" will be emailed to subscribers of ${newsletter.name} on ${when}. It will not appear on your site.`
                : `"${title}" will be emailed to subscribers of ${newsletter.name} now. It will not appear on your site.`;
        } else {
            summary = scheduled
                ? `"${title}" will be published on your site and emailed to subscribers of ${newsletter.name} on ${when}.`
                : `"${title}" will be published on your site and emailed to subscribers of ${newsletter.name} now.`;
        }
        el.createEl('p', { text: summary });

        const callout = el.createDiv({ cls: 'ghosty-posty-callout is-warning' });
        callout.createDiv({
            text: scheduled
                ? 'Once the email goes out it cannot be unsent. Until then you can unschedule the post.'
                : 'Emails cannot be unsent.'
        });
        if (!emailOnly) {
            callout.createDiv({
                cls: 'ghosty-posty-callout-detail',
                text: 'You can still edit the version on your site afterwards.'
            });
        }

        const footer = el.createDiv({ cls: 'ghosty-posty-buttons' });
        const back = footer.createEl('button', { text: 'Go back' });
        back.addEventListener('click', () => this.hideConfirm());

        let confirmLabel = emailOnly ? 'Send email' : 'Send and publish';
        if (scheduled) {
            confirmLabel = 'Schedule it';
        }
        const confirm = footer.createEl('button', { text: confirmLabel, cls: 'mod-cta' });
        confirm.addEventListener('click', () => {
            this.emailConfirmed = true;
            this.hideConfirm();
            void this.publish();
        });

        this.mainEl.hide();
        el.show();
        back.focus();
    }

    private hideConfirm(): void {
        this.confirmEl.hide();
        this.mainEl.show();
    }

    private async publish(): Promise<void> {
        this.clearError();
        this.setBusy(true);

        try {
            // 1. Images
            if (this.images.pendingCount > 0) {
                const ok = await this.images.uploadAll(this.api, (done, total) => {
                    const what = this.images.hasVideo ? 'files' : 'images';
                    this.setProgress(`Uploading ${what}: ${done} of ${total} done`, total > 0 ? done / total : 1);
                });
                void this.plugin.saveCache();
                if (!ok) {
                    this.uploadFailed = true;
                    this.setBusy(false);
                    this.renderImageProblems();
                    return;
                }
            }
            this.uploadFailed = false;

            // 2. The post itself
            this.setProgress(this.isUpdate ? 'Sending changes to Ghost...' : 'Sending the post to Ghost...', 1);

            const willEmail = this.willEmail;
            const recipients = this.recipients;
            const previousStatus = this.serverPost?.status;
            const payload = this.buildPayload(willEmail);
            const options: PublishOptions = {};
            if (willEmail) {
                options.newsletterSlug = this.selectedNewsletterSlug;
            }

            // A YouTube card only gets the thumbnail that emails show once the
            // post is on Ghost. So when this save also sends an email, the post
            // is saved without going out, completed, and only then sent.
            const embeds = this.conversionResult.youTubeEmbeds;
            const existing = this.metadata.existing;
            let release: GhostPostPatch | undefined;
            if (willEmail && embeds.length > 0) {
                const post = payload.posts[0];
                release = {
                    ...(post.status && { status: post.status }),
                    ...(post.published_at && { published_at: post.published_at }),
                    ...(post.email_only && { email_only: true }),
                    updated_at: ''
                };
                delete post.published_at;
                delete post.email_only;
                if (existing) {
                    delete post.status;
                } else {
                    post.status = 'draft';
                }
            }

            const saveOptions = release ? {} : options;
            let result = existing
                ? await this.api.updatePost(existing.id, payload, saveOptions)
                : await this.api.createPost(payload, saveOptions);

            if (!result.success) {
                this.setBusy(false);
                this.showError(result.error);
                return;
            }

            if (embeds.length > 0) {
                // The post is on Ghost now: a retry must update it, not make another.
                const saved = result.post;
                this.metadata.existing = { ...existing, id: saved.id, updatedAt: saved.updated_at, url: saved.url };
                this.serverPost = saved;

                result = await this.finishYouTubeCards(saved, embeds, release, options);
                if (!result.success) {
                    await this.plugin.linkNote(this.sourceFile, saved);
                    this.setBusy(false);
                    this.showError(`The post was saved to Ghost but has not gone out yet. ${result.error}`);
                    return;
                }
                this.serverPost = result.post;
            }

            this.onSuccess({
                post: result.post,
                previousStatus,
                emailed: willEmail,
                recipients: willEmail ? recipients : undefined,
                values: { ...this.values }
            });
            this.close();
        } catch (error) {
            this.setBusy(false);
            this.showError(error instanceof Error ? error.message : 'Something went wrong while publishing.');
        }
    }

    /**
     * Give the saved post's YouTube cards their title and thumbnail, and send
     * the post out if it was held back for this (`release`).
     *
     * Without `release` the post is already as the user asked, so this is a
     * nicety that never fails the save. With it, sending comes first: if the
     * cards can't be completed the post still goes out.
     */
    private async finishYouTubeCards(
        saved: GhostPostResult,
        embeds: YouTubeEmbed[],
        release: GhostPostPatch | undefined,
        options: PublishOptions
    ): Promise<PostResult> {
        const details = new Map<string, YouTubeDetails>();
        await Promise.all(embeds.map(async (embed) => {
            details.set(embed.videoId, await fetchYouTubeDetails(embed));
        }));

        let updatedAt = saved.updated_at;
        let lexical: string | null = null;
        const body = await this.api.getPostBody(saved.id);
        if (body.success) {
            updatedAt = body.post.updated_at;
            if (body.post.lexical) {
                lexical = completeYouTubeCards(body.post.lexical, (embed) => details.get(embed.videoId));
            }
        }

        if (!release) {
            if (!lexical) {
                return { success: true, post: saved };
            }
            const completed = await this.api.patchPost(saved.id, { lexical, updated_at: updatedAt });
            return completed.success ? completed : { success: true, post: saved };
        }

        if (lexical) {
            const sent = await this.api.patchPost(saved.id, { ...release, lexical, updated_at: updatedAt }, options);
            if (sent.success) {
                return sent;
            }
        }
        return this.api.patchPost(saved.id, { ...release, updated_at: updatedAt }, options);
    }

    private buildPayload(willEmail: boolean): GhostPostPayload {
        const { values } = this;

        let html = replaceImageUrls(this.conversionResult.html, this.images.urlMap);
        html = removeImages(html, this.images.skippedPaths);
        // Videos become Ghost video cards; any that were left out are dropped
        html = renderVideos(html, (path) => this.images.videoFor(path));

        // An email-only post has no status to change, so leave it out.
        const sendStatus = this.serverPost?.status !== 'sent';

        // Publish date: the picker when scheduling. Otherwise a past date from
        // frontmatter can backdate a post, but only one that isn't live yet.
        let publishedAt: string | undefined;
        if (sendStatus && values.status === 'scheduled') {
            publishedAt = new Date(values.scheduledAt).toISOString();
        } else if (values.status === 'published' && this.serverPost?.status !== 'published' && this.metadata.publishedAt) {
            if (new Date(this.metadata.publishedAt) <= new Date()) {
                publishedAt = this.metadata.publishedAt;
            }
        }

        const featuredImage = this.images.featured;
        const excerpt = values.excerpt.trim();

        const post: GhostPost = {
            title: values.title.trim(),
            html,
            // Always sent, so the last tag can be removed and a post un-featured.
            tags: values.tags.map((name) => ({ name })),
            featured: values.featured,
            custom_excerpt: excerpt === '' ? null : excerpt,
            ...(sendStatus && { status: values.status }),
            ...(values.visibility !== 'tiers' && { visibility: values.visibility }),
            ...(values.slug && { slug: values.slug }),
            ...(publishedAt && { published_at: publishedAt }),
            ...(featuredImage && { feature_image: featuredImage.url }),
            ...(featuredImage && featuredImage.alt && {
                feature_image_alt: featuredImage.alt.slice(0, FEATURE_ALT_MAX_LENGTH)
            }),
            ...(willEmail && this.deliveryMode === 'newsletter_only' && { email_only: true }),
            // Ghost needs the current updated_at on an update to detect collisions.
            ...(this.serverPost && { updated_at: this.serverPost.updated_at })
        };

        return { posts: [post] };
    }
}
