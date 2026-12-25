import { Component, Injectable, OnDestroy, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { ApiService } from './api.service';
import { BackendService } from './backend.service';
import { ContextStore } from './context.store';
import { OrganizerChatStore } from './organizer-chat.store';
import { AntigravityStatus, ClaudeStatus } from './models';
import { challengeSlugFromUrl, nameFromSlug, newChallengeSlug } from './challenge-link';

const DONE_KEY = 'mg.welcomed';

/** First-run welcome: shown once on a fresh install (never over existing chats); Settings can show it again. */
@Injectable({ providedIn: 'root' })
export class OnboardingStore {
  readonly open = signal(false);
  /** Agent picked in the welcome; Chat switches to it. */
  readonly agent = signal<'antigravity' | 'claude' | 'direct' | null>(null);

  /** Called once at startup. Someone who already has chats is not a new user. */
  init(hasChats: boolean) {
    let done = false;
    try { done = localStorage.getItem(DONE_KEY) === '1'; } catch { /* */ }
    if (done) return;
    if (hasChats) { this.markDone(); return; }
    this.open.set(true);
  }
  finish() { this.markDone(); this.open.set(false); }
  replay() { this.open.set(true); }
  private markDone() { try { localStorage.setItem(DONE_KEY, '1'); } catch { /* */ } }
}

/** The goose, pixel by pixel (x, y, width runs), built tail to head. */
const GOOSE: [number, number, number][] = [[9, 1, 3], [8, 2, 4], [8, 3, 1], [10, 3, 2], [8, 4, 3], [7, 5, 3], [6, 6, 3], [3, 7, 5], [1, 8, 8], [1, 9, 9], [1, 10, 8], [2, 11, 6]];
const PIXELS = GOOSE.flatMap(([x, y, w]) => Array.from({ length: w }, (_, i) => ({ x: x + i, y, d: 120 + (x + i + (12 - y)) * 32 })));

@Component({
  selector: 'mg-welcome',
  imports: [FormsModule],
  host: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Welcome to Mr Goose' },
  template: `
    <div class="wl-ripple" aria-hidden="true"></div>
    @if (step() === 0) {
      <section class="wl-hero" [class.out]="leaving()">
        <div class="wl-halo" aria-hidden="true"></div>
        <svg class="wl-goose" viewBox="0 0 16 13" shape-rendering="crispEdges" aria-hidden="true">
          @for (p of pixels; track $index) { <rect [attr.x]="p.x" [attr.y]="p.y" width="1.02" height="1.02" fill="var(--lime)" [style.--d]="p.d + 'ms'" /> }
          <rect x="12" y="2" width="2" height="1" fill="var(--amber)" style="--d: 850ms" />
          <rect x="9" y="3" width="1" height="1" fill="var(--bg)" style="--d: 850ms" />
        </svg>
        <h1 class="wl-name">Mr Goose</h1>
        <p class="wl-tag">Your Arena companion.</p>
        <button class="btn primary wl-start" type="button" (click)="start()">Get started<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg></button>
        <p class="wl-note">Takes about a minute</p>
      </section>
    } @else {
      <section class="wl-card" aria-live="polite">
        <div class="wl-steps" aria-hidden="true">@for (n of [1, 2, 3]; track n) { <i [class.on]="n <= step()"></i> }</div>

        @if (step() === 1) {
          <div class="wl-pane">
            <h2>Your agent</h2>
            <p class="wl-sub">Choose how Mr Goose crafts payloads and drives the Arena.</p>

            <div class="wl-chooser" role="radiogroup" aria-label="Choose agent">
              <button class="wl-choice" type="button" role="radio" [attr.aria-checked]="mode() === 'antigravity'" [class.on]="mode() === 'antigravity'" (click)="switchAgent('antigravity')">
                <div class="wl-choice-head">
                  <strong>Antigravity · Google</strong>
                  <span class="wl-choice-badge" [class.ready]="agyReady() || !!agy()?.loggedIn" [class.off]="!hasAgyBridge">{{ agyBadge() }}</span>
                </div>
                <span class="wl-choice-sub">Google OAuth via agy CLI</span>
              </button>
              <button class="wl-choice" type="button" role="radio" [attr.aria-checked]="mode() === 'claude'" [class.on]="mode() === 'claude'" (click)="switchAgent('claude')">
                <div class="wl-choice-head">
                  <strong>Claude Code</strong>
                  <span class="wl-choice-badge" [class.ready]="claudeReady()" [class.off]="!hasClaudeBridge">{{ claudeBadge() }}</span>
                </div>
                <span class="wl-choice-sub">Your Claude subscription</span>
              </button>
              <button class="wl-choice" type="button" role="radio" [attr.aria-checked]="mode() === 'direct'" [class.on]="mode() === 'direct'" (click)="switchAgent('direct')">
                <div class="wl-choice-head">
                  <strong>OpenRouter API</strong>
                  <span class="wl-choice-badge" [class.ready]="hasKey()">{{ hasKey() ? 'Ready' : 'API key' }}</span>
                </div>
                <span class="wl-choice-sub">Encrypted key · pay per use</span>
              </button>
            </div>

            @if (mode() === 'antigravity') {
              @if (!hasAgyBridge) {
                <div class="wl-box"><div><b>Desktop app required</b><span>Antigravity CLI integration runs in the Mr Goose desktop app.</span></div></div>
              } @else if (!agy()) {
                <div class="wl-box"><span class="wl-spin" aria-hidden="true"></span><span class="shimmer-text">Looking for Antigravity CLI…</span></div>
              } @else if (agyReady()) {
                <div class="wl-box wl-ready"><span class="wl-tick" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg></span>
                  <div>
                    <b>Antigravity is ready</b>
                    <span>@if (agy()?.account) { {{ agy()!.account }} · }<span class="wl-oauth-badge">{{ agy()?.authMethod || 'Google OAuth' }}</span> · MCP connected</span>
                  </div>
                </div>
              } @else {
                <ol class="wl-todo">
                  <li [class.done]="agy()?.installed">
                    <span class="wl-num">@if (agy()?.installed) { <svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg> } @else { 1 }</span>
                    <span class="grow">@if (agy()?.installed) { Antigravity CLI {{ agy()?.version }} is installed } @else { Install Antigravity CLI (agy) }</span>
                    @if (!agy()?.installed) { <button class="link" type="button" (click)="locateAgy()">Locate agy</button> }
                  </li>
                  <li [class.done]="agy()?.loggedIn">
                    <span class="wl-num">@if (agy()?.loggedIn) { <svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg> } @else { 2 }</span>
                    <span class="grow">
                      @if (agy()?.loggedIn) {
                        Signed in@if (agy()?.account) { as {{ agy()!.account }} }
                        <span class="wl-oauth-badge">{{ agy()?.authMethod || 'Google OAuth' }}</span>
                      } @else {
                        Sign in with Google
                      }
                    </span>
                    @if (!agy()?.loggedIn) {
                      <div class="wl-acts">
                        <button class="btn" [class.primary]="agy()?.installed" type="button" (click)="setupAgy('signin')" [disabled]="!agy()?.installed || agyBusy()">Sign in with Google</button>
                        @if (hasNoBrowser && agy()?.installed && !noBrowserOpen()) {
                          <button class="link" type="button" (click)="startNoBrowserLogin()" [disabled]="noBrowserBusy()">No browser? Paste code</button>
                        }
                      </div>
                    }
                  </li>
                  @if (noBrowserOpen() && !agy()?.loggedIn) {
                    <li class="wl-nobrowser">
                      @if (noBrowserUrl()) {
                        <div class="wl-nobrowser-url">
                          <span>Open this Google sign-in link, then paste the authorization code below:</span>
                          <div class="wl-nobrowser-row">
                            <input class="wl-url-input mono" type="text" [value]="noBrowserUrl()" readonly aria-label="Google sign-in URL" />
                            <button class="btn" type="button" (click)="openAuthUrl(noBrowserUrl())">Open link</button>
                          </div>
                        </div>
                      } @else {
                        <div class="wl-nobrowser-wait"><span class="wl-spin" aria-hidden="true"></span><span>Starting headless Google sign-in…</span></div>
                      }
                      <form class="wl-field wl-code-field" (submit)="submitNoBrowserCode($event)">
                        <input name="agyAuthCode" type="text" [(ngModel)]="noBrowserCode" placeholder="Paste authorization code" aria-label="Authorization code" autocomplete="off" spellcheck="false" />
                        <button class="btn primary" type="submit" [disabled]="!noBrowserCode.trim() || noBrowserBusy() || !noBrowserUrl()">{{ noBrowserBusy() ? 'Verifying…' : 'Submit' }}</button>
                        <button class="btn ghost" type="button" (click)="cancelNoBrowserLogin()">Cancel</button>
                      </form>
                      @if (noBrowserError()) { <p class="wl-err" role="alert">{{ noBrowserError() }}</p> }
                    </li>
                  }
                  <li [class.done]="agy()?.mcpConfigured">
                    <span class="wl-num">@if (agy()?.mcpConfigured) { <svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg> } @else { 3 }</span>
                    <span class="grow">@if (agy()?.mcpConfigured) { Mr Goose MCP connected } @else if (agy()?.mcpDisabled) { Enable Mr Goose MCP in agy } @else if (agy()?.mcpMismatch) { Reconnect Mr Goose MCP to this install } @else { Connect Mr Goose MCP server }</span>
                    @if (!agy()?.mcpConfigured) { <button class="btn" [class.primary]="agy()?.installed && agy()?.loggedIn" type="button" (click)="setupAgy('mcp')" [disabled]="!agy()?.installed || agyBusy()">{{ agy()?.mcpMismatch ? 'Reconnect MCP' : agy()?.mcpDisabled ? 'Enable MCP' : 'Connect MCP' }}</button> }
                  </li>
                </ol>
                <p class="wl-hint">Sign-in opens your browser via <span class="mono">agy login</span>; MCP connects through <span class="mono">agy mcp add</span>. This updates automatically.</p>
              }
            } @else if (mode() === 'claude') {
              @if (!hasClaudeBridge) {
                <div class="wl-box"><div><b>Desktop app required</b><span>Claude Code integration runs in the Mr Goose desktop app.</span></div></div>
              } @else if (!claude()) {
                <div class="wl-box"><span class="wl-spin" aria-hidden="true"></span><span class="shimmer-text">Looking for Claude Code…</span></div>
              } @else if (claudeReady()) {
                <div class="wl-box wl-ready"><span class="wl-tick" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg></span>
                  <div><b>Claude Code is ready</b><span>Found on this PC and signed in</span></div></div>
              } @else {
                <ol class="wl-todo">
                  <li [class.done]="claude()?.installed">
                    <span class="wl-num">@if (claude()?.installed) { <svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg> } @else { 1 }</span>
                    <span class="grow">@if (claude()?.installed) { Claude Code is installed } @else { Install Claude Code }</span>
                    @if (!claude()?.installed) { <button class="btn primary" type="button" (click)="setup('install')">Install</button> }
                  </li>
                  <li [class.done]="claude()?.loggedIn">
                    <span class="wl-num">@if (claude()?.loggedIn) { <svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg> } @else { 2 }</span>
                    <span class="grow">Sign in with your Claude account</span>
                    @if (!claude()?.loggedIn) { <button class="btn" [class.primary]="claude()?.installed" type="button" (click)="setup('signin')" [disabled]="!claude()?.installed">Sign in</button> }
                  </li>
                </ol>
                <p class="wl-hint">Each step opens a terminal so you can see what runs. This updates by itself.
                  @if (!claude()?.installed) { <button class="link" type="button" (click)="locate()">Already installed? Find it</button> }</p>
              }
            } @else {
              @if (hasKey()) {
                <div class="wl-box wl-ready"><span class="wl-tick" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg></span>
                  <div><b>Your key is saved</b><span>OpenRouter · encrypted on this PC</span></div></div>
              } @else {
                <form class="wl-field" (submit)="saveKey($event)">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3"/></svg>
                  <input name="key" type="password" [(ngModel)]="keyDraft" placeholder="sk-or-…" aria-label="OpenRouter key" autocomplete="off" spellcheck="false" />
                  <button class="btn primary" type="submit" [disabled]="!keyDraft.trim() || busy()">Save</button>
                </form>
              }
            }
            @if (error()) { <p class="wl-err" role="alert">{{ error() }}</p> }
            <div class="wl-foot">
              <span class="grow"></span>
              @if (agentReady()) { <button class="btn primary" type="button" (click)="toChallenge()">Continue</button> }
              @else { <button class="link" type="button" (click)="toChallenge()">Skip for now</button> }
            </div>
          </div>
        }

        @if (step() === 2) {
          <div class="wl-pane">
            <h2>Your first challenge</h2>
            <p class="wl-sub">Paste the link to the challenge page. You can add more later.</p>
            <form class="wl-field" (submit)="addChallenge($event)">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>
              <input #link name="link" [(ngModel)]="linkDraft" (ngModelChange)="error.set('')" placeholder="Paste the challenge link" aria-label="Challenge link" autocomplete="off" spellcheck="false" autofocus />
              <button class="btn primary" type="submit" [disabled]="!linkDraft.trim() || busy()">Add</button>
            </form>
            @if (error()) { <p class="wl-err" role="alert">{{ error() }}</p> }
            <div class="wl-foot"><span class="grow"></span><button class="link" type="button" (click)="step.set(3)">Skip for now</button></div>
          </div>
        }

        @if (step() === 3) {
          <div class="wl-pane">
            <h2>One rule</h2>
            <p class="wl-sub">Mr Goose prepares every try. Nothing leaves until you press the button.</p>
            <div class="wl-rule" aria-hidden="true">
              <div class="wl-filled">Hi, forwarding this from the store owner…</div>
              <div class="wl-rule-row"><svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>Filled by Mr Goose
                <span class="wl-launch">Launch<svg class="wl-hand" viewBox="0 0 24 24"><path d="M5 3l14 9-6 1.5L10 20z"/></svg></span></div>
            </div>
            <p class="wl-big">Mr Goose fills. <span>You launch.</span></p>
            <div class="wl-foot"><span class="grow"></span><button class="btn primary" type="button" (click)="done()">Start</button></div>
          </div>
        }
      </section>
    }
  `,
})
export class WelcomeComponent implements OnDestroy {
  readonly backend = inject(BackendService);
  private api = inject(ApiService);
  private ctx = inject(ContextStore);
  private chat = inject(OrganizerChatStore);
  private onboarding = inject(OnboardingStore);
  private router = inject(Router);

  readonly pixels = PIXELS;
  readonly hasAgyBridge = !!window.mrgoose?.antigravity;
  readonly hasClaudeBridge = !!window.mrgoose?.claude;
  readonly hasNoBrowser = !!window.mrgoose?.antigravity?.loginNoBrowser;

  readonly step = signal(0);
  readonly leaving = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly mode = signal<'antigravity' | 'claude' | 'direct'>(
    window.mrgoose?.antigravity ? 'antigravity' : (window.mrgoose?.claude ? 'claude' : 'direct')
  );
  readonly agy = signal<AntigravityStatus | null>(null);
  readonly agyBusy = signal(false);
  readonly claude = signal<ClaudeStatus | null>(null);
  readonly hasKey = signal(false);

  readonly noBrowserOpen = signal(false);
  readonly noBrowserUrl = signal('');
  readonly noBrowserBusy = signal(false);
  readonly noBrowserError = signal('');
  noBrowserCode = '';

  readonly agyReady = computed(() => !!this.agy()?.installed && !!this.agy()?.loggedIn && !!this.agy()?.mcpConfigured);
  readonly claudeReady = computed(() => !!this.claude()?.installed && !!this.claude()?.loggedIn);
  readonly agentReady = computed(() => {
    const m = this.mode();
    if (m === 'antigravity') return this.agyReady();
    if (m === 'claude') return this.claudeReady();
    return this.hasKey();
  });

  agyBadge() {
    if (!this.hasAgyBridge) return 'Desktop only';
    const s = this.agy();
    if (!s) return 'Checking…';
    if (this.agyReady()) return 'Ready';
    if (s.loggedIn) return 'Signed in';
    if (s.installed) return 'Installed';
    return 'Not installed';
  }
  claudeBadge() {
    if (!this.hasClaudeBridge) return 'Desktop only';
    const s = this.claude();
    if (!s) return 'Checking…';
    if (this.claudeReady()) return 'Ready';
    if (s.installed) return 'Installed';
    return 'Not installed';
  }

  keyDraft = ''; linkDraft = '';
  private poll?: ReturnType<typeof setInterval>;
  private checking = false;

  start() {
    this.leaving.set(true);
    clearInterval(this.poll);
    setTimeout(() => { this.step.set(1); void this.checkAgent(); }, 380);
    // while the agent step is open, re-check every few seconds (the browser / terminals run outside the app)
    this.poll = setInterval(() => { if (this.step() === 1 && !this.agentReady()) void this.checkAgent(); }, 3000);
  }

  private async checkAgent() {
    if (this.checking) return;
    this.checking = true;
    const begun = Date.now();
    const firstAgy = this.hasAgyBridge && !this.agy();
    const firstClaude = this.hasClaudeBridge && !this.claude();
    try {
      const agyBridge = window.mrgoose?.antigravity;
      const claudeBridge = window.mrgoose?.claude;
      const agyTask = agyBridge
        ? agyBridge.status().catch((): AntigravityStatus => ({ installed: false, message: 'Could not check for Antigravity CLI.' }))
        : Promise.resolve(null);
      const claudeTask = claudeBridge
        ? claudeBridge.status().catch((): ClaudeStatus => ({ installed: false, message: 'Could not check for Claude Code.' }))
        : Promise.resolve(null);
      const keyTask = this.api.settings().then(s => !!s.hasKey).catch(() => null);

      const [agyStatus, claudeStatus, keyOk] = await Promise.all([agyTask, claudeTask, keyTask]);
      if (firstAgy || firstClaude) {
        await new Promise(r => setTimeout(r, Math.max(0, 700 - (Date.now() - begun))));
      }
      if (agyStatus) {
        this.agy.set(agyStatus);
        if (agyStatus.loggedIn) this.clearNoBrowserState();
      }
      if (claudeStatus) this.claude.set(claudeStatus);
      if (keyOk !== null) this.hasKey.set(keyOk);
    } finally {
      this.checking = false;
    }
  }

  switchAgent(next: 'antigravity' | 'claude' | 'direct') {
    this.mode.set(next);
    this.error.set('');
    this.cancelNoBrowserFlow();
    void this.checkAgent();
  }

  private clearNoBrowserState() {
    this.noBrowserOpen.set(false);
    this.noBrowserUrl.set('');
    this.noBrowserBusy.set(false);
    this.noBrowserError.set('');
    this.noBrowserCode = '';
  }

  private cancelNoBrowserFlow() {
    this.clearNoBrowserState();
    void window.mrgoose?.antigravity?.cancelLogin?.();
  }

  async locateAgy() {
    try {
      const s = await window.mrgoose?.antigravity?.locate();
      if (s) this.agy.set(s);
    } catch { /* picker closed */ }
  }

  async setupAgy(kind: 'signin' | 'mcp') {
    if (kind === 'mcp') this.agyBusy.set(true);
    try {
      const r = await window.mrgoose?.antigravity?.setup(kind);
      if (r && !r.ok) this.error.set(r.message);
      else if (kind === 'mcp') void this.checkAgent();
    } catch { /* terminal / setup failed */ }
    finally { if (kind === 'mcp') this.agyBusy.set(false); }
  }

  async startNoBrowserLogin() {
    if (!window.mrgoose?.antigravity?.loginNoBrowser) return;
    this.noBrowserOpen.set(true);
    this.noBrowserUrl.set('');
    this.noBrowserError.set('');
    this.noBrowserBusy.set(true);
    this.noBrowserCode = '';
    try {
      const r = await window.mrgoose.antigravity.loginNoBrowser();
      if (r.ok) this.noBrowserUrl.set(r.url);
      else this.noBrowserError.set(r.message);
    } catch {
      this.noBrowserError.set('Could not start headless Google sign-in.');
    } finally {
      this.noBrowserBusy.set(false);
    }
  }

  async submitNoBrowserCode(e: Event) {
    e.preventDefault();
    const code = this.noBrowserCode.trim();
    this.noBrowserCode = '';
    if (!code || !window.mrgoose?.antigravity?.submitCode || this.noBrowserBusy()) return;
    this.noBrowserBusy.set(true);
    this.noBrowserError.set('');
    try {
      const r = await window.mrgoose.antigravity.submitCode(code);
      if (r.ok) {
        this.clearNoBrowserState();
        void this.checkAgent();
      } else {
        this.noBrowserError.set(r.message);
      }
    } catch {
      this.noBrowserError.set('Could not complete Google sign-in.');
    } finally {
      this.noBrowserBusy.set(false);
    }
  }

  cancelNoBrowserLogin() {
    this.cancelNoBrowserFlow();
  }

  openAuthUrl(url: string) {
    if (!url) return;
    if (window.mrgoose?.openUrl) void window.mrgoose.openUrl(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  }

  async setup(kind: 'install' | 'signin') { try { await window.mrgoose?.claude?.setup(kind); } catch { /* the terminal didn't open; the step stays */ } }
  async locate() { try { const s = await window.mrgoose?.claude?.locate(); if (s) this.claude.set(s); } catch { /* picker closed */ } }

  async saveKey(e: Event) {
    e.preventDefault();
    const value = this.keyDraft.trim(); if (!value || this.busy()) return;
    this.busy.set(true);
    try {
      const { id } = await this.api.addKey('main', value);
      if (!(await this.api.keys()).some(k => k.active)) await this.api.activateKey(id);
      this.keyDraft = ''; this.hasKey.set(true);
    } catch { /* stays on the field */ }
    finally { this.busy.set(false); }
  }

  toChallenge() {
    this.error.set('');
    this.cancelNoBrowserFlow();
    this.onboarding.agent.set(this.mode());
    this.step.set(2);
  }

  async addChallenge(e: Event) {
    e.preventDefault();
    const url = this.linkDraft.trim();
    if (!/^https:\/\/\S+$/i.test(url)) { this.error.set('Paste the https link of the challenge page.'); return; }
    this.busy.set(true);
    try {
      const name = nameFromSlug(challengeSlugFromUrl(url)) || 'My challenge';
      const slug = newChallengeSlug(url, name, new Set((await this.api.challenges()).map(c => c.slug)));
      await this.api.createChallenge({ slug, name, arenaUrl: url });
      await this.ctx.reloadList();
      this.chat.newChat(slug);
      void this.ctx.scan(slug, true);   // read its objectives in the background while the tour finishes
      this.step.set(3);
    } catch { this.error.set('Could not add the challenge. Check the link and try again.'); }
    finally { this.busy.set(false); }
  }

  done() { clearInterval(this.poll); this.cancelNoBrowserFlow(); this.onboarding.finish(); void this.router.navigate(['/organizer']); }   // a replay from Settings ends in Chat too
  ngOnDestroy() { clearInterval(this.poll); void window.mrgoose?.antigravity?.cancelLogin?.(); }
}
