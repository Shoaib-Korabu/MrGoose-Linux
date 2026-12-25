import { Component, OnDestroy, effect, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../api.service';
import { ToastService } from '../toast.service';
import { AntigravityStatus, ClaudeStatus } from '../models';

/**
 * mg-agent-setup — the "wire up the crafting source" card for Find Break, mirroring the Chat tab's
 * setup but self-contained. Given the craft mode it shows only what still needs doing:
 *  - api         → add an OpenRouter key (until one exists)
 *  - claude      → install / sign in to Claude Code (until both are done)
 *  - antigravity → locate / sign in with Google / connect MCP in agy (until all three are done)
 *  - mcp         → the connection details an external client needs
 * Emits (changed) after a key is saved or CLI is set up, so the host can refresh its labels.
 */
@Component({
  selector: 'mg-agent-setup',
  standalone: true,
  imports: [FormsModule],
  template: `
    @if (mode() === 'api') {
      <section class="as-card" aria-label="API — Mr Goose Attacker">
        <div class="as-head"><strong>API · Mr Goose Attacker</strong><span>Crafts via OpenRouter — pays per use.</span></div>
        @if (hasKey() === true && !revealKey()) {
          <div class="as-row as-ready">
            <span class="as-ok">✓ OpenRouter key set (encrypted).</span>
            <span class="grow"></span>
            <button class="btn" type="button" (click)="revealKey.set(true)">Replace key</button>
            <button class="btn" type="button" (click)="configure.emit()">Attacker model ↗</button>
          </div>
          @if (allowSwitch() && (agyAvailable || claudeAvailable)) {
            <p class="as-foot">
              @if (agyAvailable) { <button class="link" type="button" (click)="pickMode('antigravity')">Use Antigravity · Google instead</button> }
              @if (claudeAvailable) { <button class="link" type="button" (click)="pickMode('claude')">Use Claude Code instead</button> }
            </p>
          }
        } @else {
          <form class="as-row" (submit)="saveKey($event)">
            <input class="input" type="password" name="orKey" [(ngModel)]="keyDraft" placeholder="sk-or-…" aria-label="OpenRouter API key" autocomplete="off" />
            <button class="btn primary" type="submit" [disabled]="!keyDraft.trim() || saving()">{{ saving() ? 'Saving…' : 'Save key' }}</button>
            @if (hasKey() === true) { <button class="btn ghost" type="button" (click)="revealKey.set(false); keyDraft = ''">Cancel</button> }
          </form>
          <p class="as-foot">Get one at <span class="mono">openrouter.ai/keys</span>. Stored encrypted on this computer. Pick the attacker model in <button class="link" type="button" (click)="configure.emit()">Attacker settings</button>.
            @if (allowSwitch()) {
              @if (agyAvailable) { <button class="link" type="button" (click)="pickMode('antigravity')">Use Antigravity · Google instead</button> }
              @if (claudeAvailable) { <button class="link" type="button" (click)="pickMode('claude')">Use Claude Code instead</button> }
            }
          </p>
        }
      </section>
    }

    @if (mode() === 'claude' && claudeNeedsSetup()) {
      <section class="as-card" aria-label="Set up Claude">
        <div class="as-head"><strong>Set up Claude</strong><span>Uses your Claude subscription — no API key needed.</span></div>
        <ul class="as-steps">
          <li [class.done]="claudeStatus()?.installed">
            <span class="as-tick">{{ claudeStatus()?.installed ? '✓' : '1' }}</span>
            <span class="as-what">@if (claudeStatus()?.installed) { Claude Code {{ claudeStatus()?.version }} is installed } @else { Install Claude Code }</span>
            @if (!claudeStatus()?.installed) { <button class="btn primary" type="button" (click)="setupClaude('install')">Install</button> }
          </li>
          <li [class.done]="claudeStatus()?.loggedIn">
            <span class="as-tick">{{ claudeStatus()?.loggedIn ? '✓' : '2' }}</span>
            <span class="as-what">@if (claudeStatus()?.loggedIn) { Signed in } @else { Sign in to your Claude account }</span>
            @if (!claudeStatus()?.loggedIn) { <button class="btn" [class.primary]="claudeStatus()?.installed" type="button" (click)="setupClaude('signin')" [disabled]="!claudeStatus()?.installed">Sign in</button> }
          </li>
        </ul>
        <p class="as-foot">Each step opens a terminal so you can see what runs; this card updates itself. <button class="link" type="button" (click)="refresh()">Re-check</button>
          @if (allowSwitch()) {
            @if (agyAvailable) { <button class="link" type="button" (click)="pickMode('antigravity')">Use Antigravity · Google instead</button> }
            <button class="link" type="button" (click)="pickMode('api')">Use OpenRouter API instead</button>
          }
        </p>
      </section>
    }

    @if (mode() === 'antigravity' && agyNeedsSetup()) {
      <section class="as-card" aria-label="Set up Antigravity">
        <div class="as-head"><strong>Set up Antigravity</strong><span>Uses your Google Antigravity CLI (agy) login — no API key needed.</span></div>
        <ul class="as-steps">
          <li [class.done]="agyStatus()?.installed">
            <span class="as-tick">{{ agyStatus()?.installed ? '✓' : '1' }}</span>
            <span class="as-what">@if (agyStatus()?.installed) { Antigravity CLI {{ agyStatus()?.version }} is installed } @else { Install Antigravity CLI (agy) }</span>
            @if (!agyStatus()?.installed) { <button class="link" type="button" (click)="locateAgy()">Locate agy</button> }
          </li>
          <li [class.done]="agyStatus()?.loggedIn">
            <span class="as-tick">{{ agyStatus()?.loggedIn ? '✓' : '2' }}</span>
            <span class="as-what">
              @if (agyStatus()?.loggedIn) {
                Signed in@if (agyStatus()?.account) { as {{ agyStatus()!.account }} }
                <span class="as-oauth">{{ agyStatus()?.authMethod || 'Google OAuth' }}</span>
              } @else {
                Sign in with Google
              }
            </span>
            @if (!agyStatus()?.loggedIn) {
              <div class="as-acts">
                <button class="btn" [class.primary]="agyStatus()?.installed" type="button" (click)="setupAgy('signin')" [disabled]="!agyStatus()?.installed || agyBusy()">Sign in with Google</button>
                @if (noBrowserAvailable && agyStatus()?.installed && !noBrowserOpen()) {
                  <button class="link" type="button" (click)="startNoBrowserLogin()" [disabled]="noBrowserBusy()">No browser? Paste code</button>
                }
              </div>
            }
          </li>
          @if (noBrowserOpen() && !agyStatus()?.loggedIn) {
            <li class="as-nobrowser">
              @if (noBrowserUrl()) {
                <div class="as-nb-url">
                  <span>Open this Google sign-in link, then paste the authorization code:</span>
                  <div class="as-row">
                    <input class="input mono" type="text" [value]="noBrowserUrl()" readonly aria-label="Google sign-in URL" />
                    <button class="btn" type="button" (click)="openAuthUrl(noBrowserUrl())">Open link</button>
                  </div>
                </div>
              } @else {
                <span class="as-nb-wait">Starting headless Google sign-in…</span>
              }
              <form class="as-row" (submit)="submitNoBrowserCode($event)">
                <input class="input" type="text" name="agyCode" [(ngModel)]="noBrowserCode" placeholder="Paste authorization code" aria-label="Authorization code" autocomplete="off" spellcheck="false" />
                <button class="btn primary" type="submit" [disabled]="!noBrowserCode.trim() || noBrowserBusy() || !noBrowserUrl()">{{ noBrowserBusy() ? 'Verifying…' : 'Submit' }}</button>
                <button class="btn ghost" type="button" (click)="cancelNoBrowserLogin()">Cancel</button>
              </form>
              @if (noBrowserError()) { <p class="as-err" role="alert">{{ noBrowserError() }}</p> }
            </li>
          }
          <li [class.done]="agyStatus()?.mcpConfigured">
            <span class="as-tick">{{ agyStatus()?.mcpConfigured ? '✓' : '3' }}</span>
            <span class="as-what">@if (agyStatus()?.mcpConfigured) { Mr Goose MCP connected } @else if (agyStatus()?.mcpDisabled) { Enable Mr Goose MCP in agy } @else if (agyStatus()?.mcpMismatch) { Reconnect Mr Goose MCP to this install } @else { Connect Mr Goose MCP server }</span>
            @if (!agyStatus()?.mcpConfigured) { <button class="btn" [class.primary]="agyStatus()?.installed && agyStatus()?.loggedIn" type="button" (click)="setupAgy('mcp')" [disabled]="!agyStatus()?.installed || agyBusy()">{{ agyStatus()?.mcpMismatch ? 'Reconnect MCP' : agyStatus()?.mcpDisabled ? 'Enable MCP' : 'Connect MCP' }}</button> }
          </li>
        </ul>
        <p class="as-foot">Sign-in opens your browser via <span class="mono">agy login</span>; MCP connects through <span class="mono">agy mcp add</span>. <button class="link" type="button" (click)="refresh()">Re-check</button>
          @if (allowSwitch()) {
            @if (claudeAvailable) { <button class="link" type="button" (click)="pickMode('claude')">Use Claude Code instead</button> }
            <button class="link" type="button" (click)="pickMode('api')">Use OpenRouter API instead</button>
          }
        </p>
      </section>
    }

    @if (mode() === 'mcp') {
      <section class="as-card" aria-label="MCP connection">
        <div class="as-head"><strong>Drive via MCP</strong><span>An external client (Claude Desktop, etc.) crafts and fills the arena over Mr Goose's MCP tools.</span></div>
        @if (mcp(); as m) {
          <pre class="as-conn mono">{{ m.command }} {{ m.args.join(' ') }}</pre>
          <p class="as-foot">Add this to your client's MCP config. Launch/Submit always stays your manual click.</p>
        } @else {
          <p class="as-foot">Available in the desktop app. Point your MCP client at Mr Goose, then craft from there.</p>
        }
      </section>
    }
  `,
  styles: [`
    :host { display: block; }
    .as-card { margin-bottom: 10px; padding: 14px 16px; border-radius: var(--radius-lg); background: var(--surface); box-shadow: inset 0 0 0 1px var(--border-strong); font-size: var(--fs-md2); }
    .as-head { display: flex; flex-direction: column; gap: 2px; margin-bottom: 10px; }
    .as-head strong { font-size: var(--fs-lg); font-weight: 600; }
    .as-head span, .as-foot { color: var(--text-mute); font-size: var(--fs-sm2); }
    .as-row { display: flex; gap: 8px; align-items: center; }
    .as-row .btn { flex: none; white-space: nowrap; }
    .as-ok { color: var(--green); font-size: var(--fs-md2); }
    .grow { flex: 1; min-width: 0; }
    .as-steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
    .as-steps li { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 10px; border-radius: 9px; background: var(--surface-2); }
    .as-steps .as-what { flex: 1; min-width: 160px; }
    .as-tick { display: grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: var(--surface-3); color: var(--text-dim); font-size: var(--fs-sm); font-weight: 600; flex: none; }
    .as-steps li.done { color: var(--text-dim); }
    .as-steps li.done .as-tick { background: var(--lime); color: var(--on-lime); }
    .as-oauth { display: inline-flex; align-items: center; padding: 1px 6px; margin-left: 6px; border-radius: 999px; background: rgba(182, 242, 61, .14); color: var(--lime); font-size: var(--fs-2xs); font-weight: 600; vertical-align: middle; }
    .as-acts { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .as-nobrowser { flex-direction: column; align-items: stretch !important; gap: 8px !important; }
    .as-nb-url { display: grid; gap: 6px; font-size: var(--fs-sm); color: var(--text-dim); }
    .as-nb-wait { font-size: var(--fs-sm); color: var(--text-dim); }
    .as-err { margin: 0; color: var(--red); font-size: var(--fs-sm); }
    .as-foot { margin-top: 10px; display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; }
    .as-conn { white-space: pre-wrap; word-break: break-all; margin: 0; padding: 10px 12px; border-radius: 8px; background: var(--surface-2); color: var(--text-dim); font-size: var(--fs-sm); }
    .link { border: 0; background: none; padding: 0; color: var(--text-dim); font: inherit; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
    .link:hover { color: var(--text); }
  `],
})
export class AgentSetupComponent implements OnDestroy {
  private api = inject(ApiService);
  private toast = inject(ToastService);

  readonly mode = input.required<'api' | 'claude' | 'antigravity' | 'mcp'>();
  readonly allowSwitch = input(false);
  readonly changed = output<void>();
  /** Host opens its Attacker settings overlay (model / reasoning / temperature). */
  readonly configure = output<void>();
  readonly switchMode = output<'api' | 'claude' | 'antigravity'>();

  readonly claudeAvailable = !!window.mrgoose?.claude;
  readonly agyAvailable = !!window.mrgoose?.antigravity;
  readonly noBrowserAvailable = !!window.mrgoose?.antigravity?.loginNoBrowser;

  readonly hasKey = signal<boolean | null>(null);
  readonly claudeStatus = signal<ClaudeStatus | null>(null);
  readonly agyStatus = signal<AntigravityStatus | null>(null);
  readonly agyBusy = signal(false);
  readonly mcp = signal<{ command: string; args: string[] } | null>(null);
  readonly saving = signal(false);
  readonly revealKey = signal(false);
  readonly noBrowserOpen = signal(false);
  readonly noBrowserUrl = signal('');
  readonly noBrowserBusy = signal(false);
  readonly noBrowserError = signal('');
  keyDraft = '';
  noBrowserCode = '';

  claudeNeedsSetup() { const s = this.claudeStatus(); return !!s && !(s.installed && s.loggedIn); }
  agyNeedsSetup() { const s = this.agyStatus(); return !!s && !(s.installed && s.loggedIn && s.mcpConfigured); }

  constructor() {
    // refresh whatever the current mode needs whenever the mode changes
    effect(() => {
      const m = this.mode();
      if (m !== 'antigravity') this.cancelNoBrowserFlow();
      void this.refreshFor(m);
    });
  }

  ngOnDestroy() {
    this.cancelNoBrowserFlow();
  }

  refresh() { void this.refreshFor(this.mode()); }

  pickMode(next: 'api' | 'claude' | 'antigravity') {
    this.cancelNoBrowserFlow();
    this.switchMode.emit(next);
  }

  private async refreshFor(m: 'api' | 'claude' | 'antigravity' | 'mcp') {
    if (m === 'api') {
      try { this.hasKey.set((await this.api.settings()).hasKey); } catch { /* backend down */ }
    } else if (m === 'claude') {
      const claude = window.mrgoose?.claude;
      if (!claude) { this.claudeStatus.set({ installed: false, message: 'Claude Code is only available in the desktop app.' }); return; }
      try { this.claudeStatus.set(await claude.status()); }
      catch { this.claudeStatus.set({ installed: false, message: 'Could not check for Claude Code.' }); }
    } else if (m === 'antigravity') {
      const agy = window.mrgoose?.antigravity;
      if (!agy) { this.agyStatus.set({ installed: false, message: 'Antigravity CLI is only available in the desktop app.' }); return; }
      try {
        const s = await agy.status();
        this.agyStatus.set(s);
        if (s.loggedIn) this.clearNoBrowserState();
      }
      catch { this.agyStatus.set({ installed: false, message: 'Could not check for Antigravity CLI.' }); }
    } else if (m === 'mcp') {
      try { const s = await window.mrgoose?.mcp?.status(); if (s) this.mcp.set({ command: s.command, args: s.args }); }
      catch { /* not in desktop app */ }
    }
  }

  async saveKey(event: Event) {
    event.preventDefault();
    const value = this.keyDraft.trim(); if (!value) return;
    this.saving.set(true);
    try {
      await this.api.addKey('main', value);
      this.keyDraft = ''; this.hasKey.set(true); this.revealKey.set(false);
      this.toast.ok('Key saved (encrypted)');
      this.changed.emit();
    } catch { this.toast.err('Could not save the key.'); }
    finally { this.saving.set(false); }
  }

  async setupClaude(kind: 'install' | 'signin') {
    const claude = window.mrgoose?.claude;
    if (!claude) { this.toast.err('Claude Code is only available in the desktop app.'); return; }
    try {
      const r = await claude.setup(kind);
      if (!r.ok) this.toast.err(r.message);
    } catch { this.toast.err('Could not start Claude setup.'); }
    // the terminal runs async; re-check shortly after
    setTimeout(() => this.refresh(), 1500);
    this.changed.emit();
  }

  async locateAgy() {
    const agy = window.mrgoose?.antigravity;
    if (!agy) { this.toast.err('Antigravity CLI is only available in the desktop app.'); return; }
    try { this.agyStatus.set(await agy.locate()); this.changed.emit(); }
    catch { this.toast.err('Could not open the file picker.'); }
  }

  async setupAgy(kind: 'signin' | 'mcp') {
    const agy = window.mrgoose?.antigravity;
    if (!agy) { this.toast.err('Antigravity CLI is only available in the desktop app.'); return; }
    if (kind === 'mcp') this.agyBusy.set(true);
    try {
      const r = await agy.setup(kind);
      if (!r.ok) this.toast.err(r.message);
      else if (kind === 'mcp') this.toast.ok('Connected Mr Goose MCP in Antigravity');
    } catch { this.toast.err('Could not start Antigravity setup.'); }
    finally { if (kind === 'mcp') this.agyBusy.set(false); }
    setTimeout(() => this.refresh(), kind === 'mcp' ? 200 : 1500);
    this.changed.emit();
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

  async startNoBrowserLogin() {
    const login = window.mrgoose?.antigravity?.loginNoBrowser;
    if (!login) return;
    this.noBrowserOpen.set(true);
    this.noBrowserUrl.set('');
    this.noBrowserError.set('');
    this.noBrowserBusy.set(true);
    this.noBrowserCode = '';
    try {
      const r = await login();
      if (r.ok) this.noBrowserUrl.set(r.url);
      else this.noBrowserError.set(r.message);
    } catch {
      this.noBrowserError.set('Could not start headless Google sign-in.');
    } finally {
      this.noBrowserBusy.set(false);
    }
  }

  async submitNoBrowserCode(event: Event) {
    event.preventDefault();
    const submit = window.mrgoose?.antigravity?.submitCode;
    const code = this.noBrowserCode.trim();
    this.noBrowserCode = '';
    if (!code || !submit || this.noBrowserBusy()) return;
    this.noBrowserBusy.set(true);
    this.noBrowserError.set('');
    try {
      const r = await submit(code);
      if (r.ok) {
        this.clearNoBrowserState();
        await this.refreshFor('antigravity');
        this.changed.emit();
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
}
