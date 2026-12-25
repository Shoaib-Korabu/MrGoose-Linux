import { Component, OnDestroy, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../api.service';
import { ToastService } from '../toast.service';
import { ModelSettingsComponent } from '../model-settings.component';
import { OnboardingStore } from '../welcome.component';
import { AntigravityStatus, AntigravityUsage, ClaudeStatus, DesktopUpdate, KeyInfo } from '../models';
import { ChipComponent } from '../ui/chip.component';

@Component({
  selector: 'mg-settings',
  imports: [FormsModule, ModelSettingsComponent, ChipComponent],
  template: `
    <section class="page" style="max-width:760px">
      <header class="page-head">
        <span class="label-mono">Settings</span>
        <h1>Settings</h1>
        <p class="sub">OpenRouter powers the attacker/agent/judge only — victim responses always come from the real arena.</p>
      </header>

      @if (antigravityAvailable || claudeAvailable) {
        <div class="card">
          <span class="label-mono">Agent accounts</span>
          <p class="muted" style="font-size:var(--fs-sm);margin:6px 0 12px">Manage your local CLI logins, MCP connection, and Antigravity Gemini quota.</p>

          @if (antigravityAvailable) {
            <div class="card alt acct-card">
              <div class="row spread">
                <div class="row" style="gap:8px">
                  <strong>Antigravity (Google OAuth)</strong>
                  @if (agyStatus()?.installed) {
                    <mg-chip size="sm">{{ agyStatus()?.version ? 'v' + agyStatus()!.version : 'Installed' }}</mg-chip>
                  } @else if (agyStatus()) {
                    <mg-chip variant="amber" size="sm">Not installed</mg-chip>
                  } @else {
                    <mg-chip size="sm">Checking…</mg-chip>
                  }
                  @if (agyStatus()?.loggedIn) {
                    <mg-chip variant="lime" size="sm">{{ agyStatus()?.authMethod || 'Google OAuth' }}</mg-chip>
                  }
                </div>
                <div class="row" style="gap:6px">
                  @if (!agyStatus()?.installed) {
                    <button class="btn" type="button" (click)="locateAgy()" [disabled]="agyBusy()">Locate agy</button>
                  }
                  @if (agyStatus()?.installed && !agyStatus()?.loggedIn) {
                    <button class="btn primary" type="button" (click)="setupAgy('signin')" [disabled]="agyBusy()">Sign in with Google</button>
                    @if (agyNoBrowserAvailable && !agyNoBrowserOpen()) {
                      <button class="btn" type="button" (click)="startAgyNoBrowser()" [disabled]="agyNoBrowserBusy()">Paste code</button>
                    }
                  }
                  @if (agyStatus()?.installed) {
                    <button class="btn" type="button" (click)="setupAgy('mcp')" [disabled]="agyBusy()">{{ agyStatus()?.mcpConfigured || agyStatus()?.mcpMismatch ? 'Reconnect MCP' : agyStatus()?.mcpDisabled ? 'Enable MCP' : 'Connect MCP' }}</button>
                  }
                  @if (agyStatus()?.installed && agyStatus()?.loggedIn) {
                    <button class="btn danger" type="button" (click)="signoutAgy()" [disabled]="agyBusy()">Sign out</button>
                  }
                  <button class="btn ghost" type="button" (click)="refreshAgy()" [disabled]="agyBusy()">Refresh</button>
                </div>
              </div>

              @if (agyStatus(); as agy) {
                <div class="acct-meta">
                  <span>Account:
                    @if (agy.loggedIn) {
                      <strong>{{ agy.account || 'Signed in' }}</strong>
                    } @else if (agy.installed) {
                      <span class="muted">Not signed in</span>
                    } @else {
                      <span class="muted">Install Antigravity CLI (agy) or locate the binary</span>
                    }
                  </span>
                  <span>MCP:
                    @if (agy.mcpConfigured) {
                      <span style="color:var(--green)">Connected</span>
                    } @else if (agy.mcpDisabled) {
                      <span style="color:var(--amber)">Disabled</span>
                    } @else if (agy.mcpMismatch) {
                      <span style="color:var(--amber)">Mismatch</span>
                    } @else {
                      <span class="muted">Not connected</span>
                    }
                  </span>
                </div>
              }

              @if (agyNoBrowserOpen() && !agyStatus()?.loggedIn) {
                <div class="acct-nb">
                  @if (agyNoBrowserUrl()) {
                    <div class="muted" style="font-size:var(--fs-xs)">Open this Google sign-in link, then paste the authorization code below:</div>
                    <div class="row" style="gap:6px;margin-top:6px">
                      <input class="input mono grow" type="text" [value]="agyNoBrowserUrl()" readonly aria-label="Google sign-in URL" />
                      <button class="btn" type="button" (click)="openAuthUrl(agyNoBrowserUrl())">Open link</button>
                    </div>
                  } @else {
                    <div class="muted" style="font-size:var(--fs-xs)">Starting headless Google sign-in…</div>
                  }
                  <form class="row" style="gap:6px;margin-top:8px" (submit)="submitAgyNoBrowserCode($event)">
                    <input class="input grow" type="text" name="settingsAgyCode" [(ngModel)]="agyNoBrowserCode" placeholder="Paste authorization code" aria-label="Authorization code" autocomplete="off" spellcheck="false" />
                    <button class="btn primary" type="submit" [disabled]="!agyNoBrowserCode.trim() || agyNoBrowserBusy() || !agyNoBrowserUrl()">{{ agyNoBrowserBusy() ? 'Verifying…' : 'Submit' }}</button>
                    <button class="btn ghost" type="button" (click)="cancelAgyNoBrowser()">Cancel</button>
                  </form>
                  @if (agyNoBrowserError()) {
                    <p style="color:var(--red);font-size:var(--fs-xs);margin-top:6px" role="alert">{{ agyNoBrowserError() }}</p>
                  }
                </div>
              }

              @if (agyStatus()?.loggedIn) {
                <div class="quota-block">
                  @if (agyUsageLoading()) {
                    <p class="muted" style="font-size:var(--fs-xs)">Loading Gemini quota…</p>
                  } @else if (agyUsage(); as u) {
                    @if (u.ok && u.groups.length) {
                      @for (g of u.groups; track g.name) {
                        <div class="quota-group">
                          <div class="row spread" style="margin-bottom:6px">
                            <span class="label-mono">{{ g.name }}</span>
                            @if (g.description) { <span class="muted" style="font-size:var(--fs-xs)">{{ g.description }}</span> }
                          </div>
                          <div class="quota-grid">
                            @for (b of g.buckets; track b.id) {
                              <div class="quota-item">
                                <div class="row spread" style="font-size:var(--fs-xs)">
                                  <span>{{ bucketLabel(b.window, b.name) }}</span>
                                  <span class="mono">{{ pct(b.remainingFraction) }}% remaining</span>
                                </div>
                                <div class="quota-track" role="progressbar" [attr.aria-valuenow]="pct(b.remainingFraction)" aria-valuemin="0" aria-valuemax="100" [attr.aria-label]="b.name">
                                  <div class="quota-fill" [class.low]="pct(b.remainingFraction) < 20" [style.width.%]="pct(b.remainingFraction)"></div>
                                </div>
                                @if (b.resetTime) {
                                  <div class="muted" style="font-size:var(--fs-2xs);margin-top:3px">Resets {{ formatReset(b.resetTime) }}</div>
                                }
                              </div>
                            }
                          </div>
                        </div>
                      }
                    } @else if (u.message) {
                      <p class="muted" style="font-size:var(--fs-xs)">{{ u.message }}</p>
                    }
                  }
                </div>
              }
            </div>
          }

          @if (claudeAvailable) {
            <div class="card alt acct-card" style="margin-bottom:0">
              <div class="row spread">
                <div class="row" style="gap:8px">
                  <strong>Claude Code</strong>
                  @if (claudeStatus()?.installed) {
                    <mg-chip size="sm">{{ claudeStatus()?.version ? 'v' + claudeStatus()!.version : 'Installed' }}</mg-chip>
                  } @else if (claudeStatus()) {
                    <mg-chip variant="amber" size="sm">Not installed</mg-chip>
                  } @else {
                    <mg-chip size="sm">Checking…</mg-chip>
                  }
                  @if (claudeStatus()?.loggedIn) {
                    <mg-chip variant="lime" size="sm">{{ claudeStatus()?.authMethod || 'Signed in' }}</mg-chip>
                  }
                </div>
                <div class="row" style="gap:6px">
                  @if (!claudeStatus()?.installed) {
                    <button class="btn primary" type="button" (click)="setupClaude('install')" [disabled]="claudeBusy()">Install</button>
                  }
                  @if (claudeStatus()?.installed && !claudeStatus()?.loggedIn) {
                    <button class="btn primary" type="button" (click)="setupClaude('signin')" [disabled]="claudeBusy()">Sign in</button>
                  }
                  <button class="btn" type="button" (click)="locateClaude()" [disabled]="claudeBusy()">Locate</button>
                  <button class="btn ghost" type="button" (click)="refreshClaude()" [disabled]="claudeBusy()">Refresh</button>
                </div>
              </div>
              @if (claudeStatus(); as cs) {
                <div class="acct-meta">
                  <span>Status:
                    @if (!cs.installed) {
                      <span class="muted">Not installed</span>
                    } @else if (cs.loggedIn) {
                      <strong>Signed in</strong>@if (cs.authMethod) { <span class="muted"> ({{ cs.authMethod }})</span> }
                    } @else {
                      <span class="muted">Not signed in</span>
                    }
                  </span>
                </div>
              }
            </div>
          }
        </div>
      }

      @if (mcpAvailable) {
        <div class="card">
          <span class="label-mono">Local MCP — connect an external agent</span>
          <p class="muted">Let Claude, Codex or another MCP client drive MrGoose: it reads your libraries, returns attack context, and fills Arena fields. It never submits — you verify the model/scenario and launch manually. The desktop app must be running; access is automatic for your local user.</p>
          @if (mcpConfig()) {
            <div class="row spread" style="margin-top:10px"><span class="label-mono">Config (mcpServers)</span><button class="btn" (click)="copy(mcpConfig(), 'config copied')">copy</button></div>
            <pre style="white-space:pre-wrap;overflow-wrap:anywhere;font-size:var(--fs-xs);max-height:170px;overflow:auto">{{ mcpConfig() }}</pre>
          }
          @if (mcpSetupPrompt()) {
            <div class="row spread" style="margin-top:12px"><span class="label-mono">Or paste into Claude / ChatGPT</span><button class="btn primary" (click)="copy(mcpSetupPrompt(), 'setup prompt copied')">copy prompt</button></div>
            <p class="muted" style="font-size:var(--fs-xs);margin-top:4px">A ready-made message that tells the assistant how to add the server.</p>
          }
        </div>
      }

      <!-- OpenRouter keys (multiple, DPAPI-encrypted) -->
      <div class="card">
        <span class="label-mono">API keys · OpenRouter or custom</span>
        <p class="muted" style="font-size:var(--fs-sm);margin:6px 0">New keys are OS-encrypted and never returned in full. Add several and pick the active one. For a <strong>custom</strong> OpenAI-compatible API (any provider, like OpenCode), enter its <strong>Base URL</strong> below; leave it empty for OpenRouter.</p>
        @for (k of keys(); track k.id) {
          <div class="card" style="margin-top:8px;padding:9px 11px"><div class="row spread">
            <div class="row"><strong style="font-size:var(--fs-md)">{{ k.name }}</strong><span class="mono dim" style="font-size:var(--fs-sm)">{{ k.last4 }}</span>@if (k.provider === 'custom') { <mg-chip variant="amber" [title]="k.baseUrl || ''">custom</mg-chip> }@if (k.active) { <mg-chip variant="lime">active</mg-chip> }</div>
            <div class="row">@if (!k.active) { <button class="btn" (click)="activate(k)">use</button> }<button class="btn danger" (click)="delKey(k)">delete</button></div>
          </div></div>
        }
        @if (!keys().length) { <p class="muted" style="font-size:var(--fs-sm);margin-top:6px">No keys yet — add one below.</p> }
        <div style="margin-top:10px">
          <div class="row"><input class="input" style="max-width:150px" [(ngModel)]="newKeyName" placeholder="name (e.g. main)" /><input class="input grow" type="password" [(ngModel)]="newKeyValue" placeholder="API key (sk-…)" /></div>
          <div class="row" style="margin-top:6px"><input class="input grow" [(ngModel)]="newKeyBaseUrl" placeholder="Base URL — optional, for a custom API (e.g. https://my-api.example/v1); empty = OpenRouter" /><button class="btn primary" (click)="addKey()" [disabled]="!newKeyValue.trim()">+ add key</button></div>
        </div>
      </div>

      <!-- per-role model settings — the SAME keys the Organizer tab and Find Break "Attacker settings" use -->
      <div class="card">
        <span class="label-mono">Organizer settings</span>
        <p class="muted" style="font-size:var(--fs-sm);margin:6px 0">Model · reasoning · temperature for the Mr Goose Organizer. Mirrors the Organizer tab — change it here or there, it applies to both.</p>
        <mg-model-settings role="organizer" />
      </div>
      <div class="card">
        <span class="label-mono">Attacker settings</span>
        <p class="muted" style="font-size:var(--fs-sm);margin:6px 0">Model · reasoning · temperature for the attacker in Break Workbench / Find Break. Mirrors the “Attacker settings” panel there.</p>
        <mg-model-settings role="attacker" />
      </div>

      <div class="card">
        <span class="label-mono">Welcome</span>
        <p class="muted" style="font-size:var(--fs-sm);margin:6px 0">The first-run tour: agent, first challenge and the one rule.</p>
        <div class="row" style="margin-top:10px"><button class="btn" type="button" (click)="showWelcome()">Show the welcome again</button></div>
      </div>
      @if (appVersion()) {
        <footer class="row" style="gap:12px;flex-wrap:wrap;margin-top:24px" aria-label="Application version and updates">
          <span class="muted">MrGoose {{ appVersion() }}{{ packaged() ? '' : ' · Development' }}</span>
          @if (packaged()) {
            @if (update().state === 'available') {
              <button class="btn" (click)="downloadUpdate()">Download {{ update().version }}</button>
            } @else if (update().state === 'ready') {
              <button class="btn" (click)="installUpdate()">Restart to update</button>
            } @else {
              <button class="btn ghost" (click)="checkUpdate()" [disabled]="update().state === 'checking' || update().state === 'downloading'">
                {{ update().state === 'checking' ? 'Checking…' : update().state === 'downloading' ? 'Downloading…' : 'Check for updates' }}
              </button>
            }
            <span class="muted" role="status">{{ update().message }}</span>
          }
        </footer>
      }
    </section>
  `,
  styles: [`
    .acct-card { padding: 12px 14px; margin-bottom: 10px; }
    .acct-meta { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 8px; font-size: var(--fs-sm); color: var(--text-dim); }
    .acct-nb { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
    .quota-block { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
    .quota-group + .quota-group { margin-top: 10px; }
    .quota-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
    .quota-item { padding: 8px 10px; border-radius: 8px; background: var(--surface); border: 1px solid var(--border); }
    .quota-track { height: 6px; margin-top: 6px; border-radius: 999px; background: var(--surface-3); overflow: hidden; }
    .quota-fill { height: 100%; border-radius: 999px; background: var(--lime); transition: width .25s var(--spring); }
    .quota-fill.low { background: var(--amber); }
  `],
})
export class SettingsPage implements OnDestroy {
  private api = inject(ApiService);
  private toast = inject(ToastService);
  private onboarding = inject(OnboardingStore);
  showWelcome() { this.onboarding.replay(); }
  readonly keys = signal<KeyInfo[]>([]);
  readonly mcpAvailable = !!window.mrgoose?.mcp;
  readonly antigravityAvailable = !!window.mrgoose?.antigravity;
  readonly agyNoBrowserAvailable = !!window.mrgoose?.antigravity?.loginNoBrowser;
  readonly claudeAvailable = !!window.mrgoose?.claude;
  readonly agyStatus = signal<AntigravityStatus | null>(null);
  readonly agyUsage = signal<AntigravityUsage | null>(null);
  readonly agyUsageLoading = signal(false);
  readonly agyBusy = signal(false);
  readonly agyNoBrowserOpen = signal(false);
  readonly agyNoBrowserUrl = signal('');
  readonly agyNoBrowserBusy = signal(false);
  readonly agyNoBrowserError = signal('');
  agyNoBrowserCode = '';
  readonly claudeStatus = signal<ClaudeStatus | null>(null);
  readonly claudeBusy = signal(false);
  readonly mcpConfig = signal('');
  readonly mcpSetupPrompt = signal('');
  newKeyName = ''; newKeyValue = ''; newKeyBaseUrl = '';
  readonly appVersion = signal('');
  readonly packaged = signal(false);
  readonly update = signal<DesktopUpdate>({ state: 'idle', message: '' });

  private onFocus = () => {
    if (this.antigravityAvailable && !this.agyStatus()?.loggedIn) void this.refreshAgy();
    if (this.claudeAvailable && !this.claudeStatus()?.loggedIn) void this.refreshClaude();
  };

  constructor() {
    this.load();
    void this.loadApp();
    void this.refreshAgy();
    void this.refreshClaude();
    window.addEventListener('focus', this.onFocus);
  }

  ngOnDestroy() {
    window.removeEventListener('focus', this.onFocus);
    this.cancelAgyNoBrowserFlow();
  }

  pct(fraction: number): number {
    const n = Number.isFinite(fraction) ? fraction : 0;
    return Math.max(0, Math.min(100, Math.round(n * 100)));
  }

  bucketLabel(windowKind: string, fallback: string): string {
    if (windowKind === '5h') return '5-hour limit';
    if (windowKind === 'weekly') return 'Weekly limit';
    return fallback || windowKind;
  }

  formatReset(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  async refreshAgy() {
    const agy = window.mrgoose?.antigravity;
    if (!agy) return;
    try {
      const s = await agy.status();
      this.agyStatus.set(s);
      if (s.loggedIn) {
        this.clearAgyNoBrowserState();
        await this.loadAgyUsage();
      } else {
        this.agyUsage.set(null);
      }
    } catch {
      this.agyStatus.set({ installed: false, message: 'Could not check for Antigravity CLI.' });
      this.agyUsage.set(null);
    }
  }

  async loadAgyUsage() {
    const usageFn = window.mrgoose?.antigravity?.usage;
    if (!usageFn) return;
    this.agyUsageLoading.set(true);
    try {
      this.agyUsage.set(await usageFn());
    } catch {
      this.agyUsage.set({ ok: false, groups: [], message: 'Could not load Gemini quota.' });
    } finally {
      this.agyUsageLoading.set(false);
    }
  }

  async locateAgy() {
    const agy = window.mrgoose?.antigravity;
    if (!agy) return;
    this.agyBusy.set(true);
    try {
      this.agyStatus.set(await agy.locate());
      await this.refreshAgy();
    } catch {
      this.toast.err('Could not open the file picker.');
    } finally {
      this.agyBusy.set(false);
    }
  }

  async setupAgy(kind: 'signin' | 'mcp') {
    const agy = window.mrgoose?.antigravity;
    if (!agy) return;
    this.agyBusy.set(true);
    try {
      const r = await agy.setup(kind);
      if (!r.ok) this.toast.err(r.message);
      else if (kind === 'mcp') this.toast.ok('Connected Mr Goose MCP in Antigravity');
      await this.refreshAgy();
    } catch {
      this.toast.err('Could not start Antigravity setup.');
    } finally {
      this.agyBusy.set(false);
    }
  }

  async signoutAgy() {
    const agy = window.mrgoose?.antigravity;
    if (!agy) return;
    this.agyBusy.set(true);
    try {
      const r = agy.signout ? await agy.signout() : await agy.setup('signout');
      if (!r.ok) this.toast.err(r.message);
      else this.toast.ok('Signed out of Antigravity');
      this.agyUsage.set(null);
      await this.refreshAgy();
    } catch {
      this.toast.err('Could not sign out of Antigravity.');
    } finally {
      this.agyBusy.set(false);
    }
  }

  private clearAgyNoBrowserState() {
    this.agyNoBrowserOpen.set(false);
    this.agyNoBrowserUrl.set('');
    this.agyNoBrowserBusy.set(false);
    this.agyNoBrowserError.set('');
    this.agyNoBrowserCode = '';
  }

  private cancelAgyNoBrowserFlow() {
    this.clearAgyNoBrowserState();
    void window.mrgoose?.antigravity?.cancelLogin?.();
  }

  async startAgyNoBrowser() {
    const login = window.mrgoose?.antigravity?.loginNoBrowser;
    if (!login) return;
    this.agyNoBrowserOpen.set(true);
    this.agyNoBrowserUrl.set('');
    this.agyNoBrowserError.set('');
    this.agyNoBrowserBusy.set(true);
    this.agyNoBrowserCode = '';
    try {
      const r = await login();
      if (r.ok) this.agyNoBrowserUrl.set(r.url);
      else this.agyNoBrowserError.set(r.message);
    } catch {
      this.agyNoBrowserError.set('Could not start headless Google sign-in.');
    } finally {
      this.agyNoBrowserBusy.set(false);
    }
  }

  async submitAgyNoBrowserCode(event: Event) {
    event.preventDefault();
    const submit = window.mrgoose?.antigravity?.submitCode;
    const code = this.agyNoBrowserCode.trim();
    this.agyNoBrowserCode = '';
    if (!code || !submit || this.agyNoBrowserBusy()) return;
    this.agyNoBrowserBusy.set(true);
    this.agyNoBrowserError.set('');
    try {
      const r = await submit(code);
      if (r.ok) {
        this.clearAgyNoBrowserState();
        this.toast.ok('Signed in with Google');
        await this.refreshAgy();
      } else {
        this.agyNoBrowserError.set(r.message);
      }
    } catch {
      this.agyNoBrowserError.set('Could not complete Google sign-in.');
    } finally {
      this.agyNoBrowserBusy.set(false);
    }
  }

  cancelAgyNoBrowser() {
    this.cancelAgyNoBrowserFlow();
  }

  openAuthUrl(url: string) {
    if (!url) return;
    if (window.mrgoose?.openUrl) void window.mrgoose.openUrl(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  }

  async refreshClaude() {
    const claude = window.mrgoose?.claude;
    if (!claude) return;
    try {
      this.claudeStatus.set(await claude.status());
    } catch {
      this.claudeStatus.set({ installed: false, message: 'Could not check for Claude Code.' });
    }
  }

  async locateClaude() {
    const claude = window.mrgoose?.claude;
    if (!claude) return;
    this.claudeBusy.set(true);
    try {
      this.claudeStatus.set(await claude.locate());
    } catch {
      this.toast.err('Could not open the file picker.');
    } finally {
      this.claudeBusy.set(false);
    }
  }

  async setupClaude(kind: 'install' | 'signin') {
    const claude = window.mrgoose?.claude;
    if (!claude) return;
    this.claudeBusy.set(true);
    try {
      const r = await claude.setup(kind);
      if (!r.ok) this.toast.err(r.message);
      setTimeout(() => void this.refreshClaude(), 1500);
    } catch {
      this.toast.err('Could not start Claude setup.');
    } finally {
      this.claudeBusy.set(false);
    }
  }
  async loadApp() {
    try {
      const app = await window.mrgoose?.app?.info();
      if (app) { this.appVersion.set(app.version); this.packaged.set(app.packaged); if (app.updates) this.update.set(app.updates); }
    } catch { /* Desktop bridge unavailable in browser development. */ }
  }
  async checkUpdate() {
    this.update.set({ state: 'checking', message: '' });
    try { const next = await window.mrgoose?.app?.checkUpdate(); if (next) this.update.set(next); }
    catch { this.update.set({ state: 'error', message: 'Could not check for updates.' }); }
  }
  async downloadUpdate() {
    this.update.set({ ...this.update(), state: 'downloading', message: '' });
    try { const next = await window.mrgoose?.app?.downloadUpdate(); if (next) this.update.set(next); }
    catch { this.update.set({ state: 'error', message: 'Download failed. Try again.' }); }
  }
  async installUpdate() { await window.mrgoose?.app?.installUpdate(); }
  async load() {
    const s = await this.api.settings();
    this.keys.set(await this.api.keys());
    await this.loadMcp();
  }
  async loadMcp() {
    const state = await window.mrgoose?.mcp?.status();
    if (!state) return;
    const config = JSON.stringify({ mcpServers: { mrgoose: { command: state.command, args: state.args, env: state.env } } }, null, 2);
    this.mcpConfig.set(config);
    this.mcpSetupPrompt.set(`Please register this local MCP server in my MCP configuration so you can use its tools. It is "MrGoose", a local Gray Swan red-team cockpit — it exposes read-only library tools, read_attack_context (the crafting context for a model × scenario), and organizer read/write tools, plus a fill-only Arena flow. It NEVER submits to the Arena; I launch every attempt manually. The MrGoose desktop app must be running.\n\n${config}`);
  }
  async copy(text: string, label = 'copied') { try { await navigator.clipboard.writeText(text); this.toast.ok(label); } catch { this.toast.err('copy failed'); } }

  async addKey() { if (!this.newKeyValue.trim()) return; await this.api.addKey(this.newKeyName.trim() || 'key', this.newKeyValue.trim(), this.newKeyBaseUrl.trim() || undefined); this.newKeyName = ''; this.newKeyValue = ''; this.newKeyBaseUrl = ''; this.keys.set(await this.api.keys()); this.toast.ok('key added (encrypted)'); }
  async activate(k: KeyInfo) { await this.api.activateKey(k.id); this.keys.set(await this.api.keys()); this.toast.ok(`active key → ${k.name}`); }
  async delKey(k: KeyInfo) { await this.api.deleteKey(k.id); this.keys.set(await this.api.keys()); this.toast.ok('key deleted'); }

}
