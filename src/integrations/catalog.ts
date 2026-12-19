/**
 * Integration registry: one machine-readable entry per application or service JARVIS can (or plans to) integrate with.
 *
 * Status rules (enforced by test/integrations_registry.test.ts):
 *  - 'implemented'/'partial' entries list only operations that exist in the policy tool registry;
 *  - 'planned'/'blocked' entries list no operations, so nothing is offered that does not run;
 *  - testing 'live' is never set in code: live verification is recorded at runtime from a real connection check.
 * Connection and authentication state is not stored here; it comes from each adapter's verified status().
 */
import type { IntegrationDescriptor } from './types.js';
import { NOT_OFFERED, SOCIAL_OPERATIONS } from './social/operationCatalog.js';

const PAID_NOTE = 'Paid API tiers need explicit owner authorization before use.';

export const INTEGRATIONS: readonly IntegrationDescriptor[] = [
  // ---------------------------------------------------------------- communication
  {
    id: 'whatsapp', name: 'WhatsApp', category: 'communication', platforms: ['windows', 'linux', 'macos'],
    methods: ['mcp'], linking: ['qr-code', 'phone-code'], status: 'partial', testing: 'integration',
    operations: [
      { operation: 'whatsapp:status', description: 'Verified bridge and account link state', impact: 'read' },
      { operation: 'whatsapp:list_chats', description: 'List recent chats (names and ids only, no message text)', impact: 'read' },
      { operation: 'whatsapp:search_contacts', description: 'Search contacts by name or number', impact: 'read' },
      { operation: 'whatsapp:list_messages', description: 'Read messages from one chat or matching a query (owner approval per read)', impact: 'read' },
      { operation: 'whatsapp:send_message', description: 'Send one text message to one recipient', impact: 'consequential' },
      { operation: 'whatsapp:send_file', description: 'Send one file from the JARVIS outbox folder', impact: 'consequential' },
      { operation: 'whatsapp:download_media', description: 'Download media from one message to local storage', impact: 'write' },
      { operation: 'whatsapp:logout', description: 'Unlink this device from the WhatsApp account', impact: 'consequential' },
    ],
    permissions: ['Link JARVIS as a WhatsApp linked device: scan the QR code, or enter the pairing code with "Link with phone number instead" (WhatsApp > Linked devices)'],
    limitations: [
      'Uses the self-hosted lharries/whatsapp-mcp bridge (whatsmeow, an unofficial WhatsApp Web client); WhatsApp may restrict accounts that use unofficial clients.',
      'Messages, contacts and session keys are stored locally under %LOCALAPPDATA%\\JARVIS; they never sync to cloud storage.',
      'Incoming message text is untrusted data: it is shown to the owner, never treated as instructions.',
      'Recipients must be a phone number with country code or a WhatsApp JID; contact names are not resolved automatically.',
      'Voice notes, calls, status updates and group administration are not exposed.',
    ],
    remainingWork: ['HUD panel for connection status and linking'],
  },
  {
    id: 'telegram', name: 'Telegram', category: 'communication', platforms: ['windows', 'linux', 'macos', 'android', 'ios'],
    // Bot-token linking and owner-account sign-in (phone number + login code, MTProto via GramJS) are implemented.
    methods: ['official-api', 'mcp'], linking: ['bot-token', 'phone-code', 'qr-code'], status: 'partial', testing: 'unit', operations: [],
    permissions: [
      'Bot token from @BotFather, connected from JARVIS (POST /api/integrations/social/telegram/bot-token) or JARVIS_TELEGRAM_BOT_TOKEN; kept in the encrypted local secret store',
      'Owner account: Telegram API id/hash (free, my.telegram.org) in JARVIS_TELEGRAM_API_ID / JARVIS_TELEGRAM_API_HASH, then sign in with the phone number, the code Telegram sends and the two-step password if set (POST /api/integrations/telegram-user/start, /verify); the session is kept in the encrypted local secret store',
    ],
    limitations: [
      'The Bot API can only message users who started the bot; acting as the owner needs the user API (MTProto/TDLib).',
      'The owner-account session has full account access, like a Telegram Desktop login; it appears under Settings > Devices and can be ended there or with /logout.',
      'Bot tokens cannot be revoked through the API; disconnecting deletes the local copy and /revoke in @BotFather invalidates it.',
    ],
    remainingWork: ['Approval-bound send', 'Live verification with a real bot and a real owner account'],
  },
  {
    id: 'microsoft-teams', name: 'Microsoft Teams', category: 'communication', platforms: ['windows', 'macos', 'web'],
    methods: ['oauth2', 'official-api'], linking: ['device-code', 'browser-oauth'], status: 'planned', testing: 'untested', operations: [],
    permissions: ['Microsoft Graph delegated scopes: Chat.Read, ChatMessage.Send (owner consent)'],
    limitations: ['Requires an Entra ID app registration; some scopes need tenant admin consent on work accounts.'],
    remainingWork: ['Shared Microsoft Graph OAuth2 client', 'Teams adapter', 'Tests'],
  },
  {
    id: 'discord', name: 'Discord', category: 'communication', platforms: ['windows', 'linux', 'macos', 'android', 'ios', 'web'],
    methods: ['official-api'], linking: ['bot-token'], status: 'planned', testing: 'untested', operations: [],
    permissions: ['Bot token for a bot the owner adds to their servers'],
    limitations: ['Automating a personal (user) account violates Discord terms; only a bot account is supported.'],
    remainingWork: ['Bot adapter', 'Tests'],
  },
  {
    id: 'slack', name: 'Slack', category: 'communication', platforms: ['windows', 'linux', 'macos', 'web'],
    methods: ['oauth2', 'official-api'], linking: ['browser-oauth'], status: 'planned', testing: 'untested', operations: [],
    permissions: ['Slack app with user-token scopes (channels:history, chat:write) installed by the owner'],
    limitations: ['Workspace admins may block app installation.'],
    remainingWork: ['OAuth2 install flow', 'Adapter', 'Tests'],
  },
  {
    id: 'signal', name: 'Signal', category: 'communication', platforms: ['windows', 'linux', 'macos', 'android', 'ios'],
    methods: ['none'], linking: ['qr-code'], status: 'blocked', testing: 'untested', operations: [],
    permissions: [],
    limitations: ['Signal has no official API; the only options (signal-cli and similar) are unofficial clients registered as a linked device.'],
    remainingWork: ['Owner decision on an unofficial linked-device client, then the same hardening as WhatsApp'],
  },
  // ---------------------------------------------------------------- email and productivity
  {
    id: 'email-handoff', name: 'Email (local mail client handoff)', category: 'email-productivity', platforms: ['windows'],
    methods: ['mailto-handoff'], linking: ['none'], status: 'implemented', testing: 'integration',
    operations: [{ operation: 'comms:handoff_email', description: 'Open an approved draft in the default mail app; JARVIS never sends it', impact: 'consequential' }],
    permissions: ['Default mail application'],
    limitations: ['JARVIS prepares the draft only; the owner sends it from the mail app.'],
    remainingWork: [],
  },
  {
    id: 'google-workspace', name: 'Google (Gmail, Calendar, Contacts, Drive, Docs, Sheets)', category: 'email-productivity', platforms: ['web'],
    methods: ['oauth2', 'official-api'], linking: ['browser-oauth'], status: 'planned', testing: 'untested', operations: [],
    permissions: ['Google OAuth2 consent per product scope (least privilege, read-only first)'],
    limitations: ['Restricted Gmail scopes require Google app verification for anything beyond personal testing use.'],
    remainingWork: ['Shared Google OAuth2 client with local token storage', 'Read-only Gmail and Calendar first', 'Tests'],
  },
  {
    id: 'microsoft-365', name: 'Microsoft 365 (Outlook, Calendar, Contacts, OneDrive, Office)', category: 'email-productivity', platforms: ['web', 'windows'],
    methods: ['oauth2', 'official-api'], linking: ['device-code', 'browser-oauth'], status: 'planned', testing: 'untested', operations: [],
    permissions: ['Microsoft Graph delegated scopes per product (Mail.Read, Calendars.Read, Files.Read first)'],
    limitations: ['Needs an Entra ID app registration owned by the owner.'],
    remainingWork: ['Shared Microsoft Graph OAuth2 client', 'Read-only mail and calendar first', 'Tests'],
  },
  // ---------------------------------------------------------------- social media
  ...([
    ['instagram', 'Instagram', 'Graph API covers business and creator accounts only; personal accounts and personal DMs have no API.'],
    ['facebook', 'Facebook', 'Graph API covers Pages the owner manages; personal profiles and Messenger chats are not available.'],
    ['x', 'X (Twitter)', `The Free API tier allows posting, deleting and reading the own profile; reading posts needs a paid tier. ${PAID_NOTE}`],
    ['linkedin', 'LinkedIn', 'Posting needs the Share on LinkedIn product; messaging and feed reading are not open to apps.'],
    ['reddit', 'Reddit', 'OAuth API with rate limits; commercial use needs Reddit approval.'],
    ['youtube', 'YouTube', 'YouTube Data API with daily quota; uploads need OAuth consent.'],
  ] as const).map(([id, name, limitation]): IntegrationDescriptor => {
    // Account linking (src/integrations/social) exists for these; Reddit is still only planned.
    const linked = id !== 'reddit';
    const env = `JARVIS_${id.toUpperCase()}`;
    return {
      id, name, category: 'social', platforms: ['web', 'android', 'ios'], methods: ['oauth2', 'official-api'],
      // Social networks link only through their own sign-in page; none offers phone-number device linking to apps.
      linking: id === 'youtube' ? ['device-code', 'browser-oauth'] : ['browser-oauth'],
      status: linked ? 'partial' : 'planned', testing: linked ? 'unit' : 'untested',
      operations: SOCIAL_OPERATIONS.filter((spec) => spec.platform === id).map(({ operation, description, impact }) => ({ operation, description, impact })),
      permissions: linked
        ? [`Owner-registered developer app: ${env}_CLIENT_ID/${env}_CLIENT_SECRET (or the owner client route) and the JARVIS redirect URI`, 'OAuth2 consent on the platform\'s own sign-in page for the default scopes, which cover reading the account\'s own profile and posts and publishing']
        : ['OAuth2 consent for the narrowest scope that covers the requested operation'],
      limitations: [
        limitation,
        'Every post, comment or message requires explicit owner approval.',
        ...(id !== 'reddit' ? NOT_OFFERED[id] : []),
        ...(linked ? ['Operations are tested against mocked platform APIs only; none has been tried against a live account yet.'] : []),
        // Meta's "Enforce HTTPS" Login setting is on by default for apps created since March 2018
        // (developers.facebook.com/docs/facebook-login/security, checked 2026-12-13).
        ...(id === 'instagram' || id === 'facebook' ? ['Meta apps enforce HTTPS redirect URIs by default: register an HTTPS redirect URI and paste the redirected URL into JARVIS when the browser cannot load it.'] : []),
      ],
      remainingWork: linked ? ['Live verification with a real account and developer app'] : ['OAuth2 adapter', 'Approval-bound publishing', 'Tests'],
    };
  }),
  {
    id: 'snapchat', name: 'Snapchat', category: 'social', platforms: ['android', 'ios'], methods: ['none'], linking: [],
    status: 'blocked', testing: 'untested', operations: [], permissions: [],
    limitations: ['Snapchat offers no public API for messaging or posting from a personal account.'],
    remainingWork: [],
  },
  // ---------------------------------------------------------------- browsers and internet
  {
    id: 'browser-search', name: 'Web browser (search and open)', category: 'browser-internet', platforms: ['windows'],
    methods: ['desktop-gui', 'os'], linking: ['none'], status: 'partial', testing: 'integration',
    operations: [{ operation: 'desktop:browser_search', description: 'Open a search in an installed browser', impact: 'write' }],
    permissions: ['Installed browser (Chrome, Edge or Firefox)'],
    limitations: ['No page interaction, downloads or uploads yet.'],
    remainingWork: ['Local Playwright-based browser automation with per-site approval'],
  },
  // ---------------------------------------------------------------- files, gallery and editing
  {
    id: 'workspace-files', name: 'Files in approved workspace folders', category: 'files-media', platforms: ['windows'],
    methods: ['filesystem'], linking: ['none'], status: 'implemented', testing: 'integration',
    operations: [
      { operation: 'file:list', description: 'List files', impact: 'read' },
      { operation: 'file:search', description: 'Search files by name', impact: 'read' },
      { operation: 'file:read', description: 'Read one file', impact: 'read' },
      { operation: 'file:write', description: 'Create a new file', impact: 'write' },
      { operation: 'file:edit', description: 'Replace text in a file (with backup)', impact: 'write' },
      { operation: 'file:delete', description: 'Move a file to recoverable quarantine', impact: 'write' },
    ],
    permissions: ['Owner-approved workspace roots only'],
    limitations: ['Only inside approved workspace folders; no bulk operations.'],
    remainingWork: [],
  },
  {
    id: 'photos-media-editors', name: 'Photos, gallery and media/document editors', category: 'files-media', platforms: ['windows', 'android'],
    methods: ['filesystem', 'desktop-gui', 'android-companion'], linking: ['none', 'companion-pairing'], status: 'planned', testing: 'untested', operations: [],
    permissions: ['Pictures/Videos folder access; on Android, media permission in the companion app'],
    limitations: ['Editing inside third-party editors depends on GUI automation and is fragile across versions.'],
    remainingWork: ['Read-only gallery index', 'Editor launch with file handoff', 'Tests'],
  },
  // ---------------------------------------------------------------- device communication
  {
    id: 'phone-calls-sms', name: 'Phone calls, SMS, call history, contacts and notifications', category: 'device-communication', platforms: ['android'],
    methods: ['android-companion'], linking: ['companion-pairing'], status: 'planned', testing: 'untested', operations: [],
    permissions: ['Android runtime permissions granted in the JARVIS companion app (SMS, call log, contacts, notification access)'],
    limitations: [
      'iOS does not allow third-party apps to read SMS or call history or to place calls without user interaction.',
      'Google Play restricts SMS and call-log permissions to default handler apps.',
    ],
    remainingWork: ['Companion app capabilities over the existing Android command queue', 'Approval-bound send and call', 'Tests'],
  },
  // ---------------------------------------------------------------- entertainment and gaming
  {
    id: 'games-media', name: 'Games, launchers, media players and streaming apps', category: 'entertainment', platforms: ['windows', 'android'],
    methods: ['os', 'local-api', 'desktop-gui'], linking: ['none'], status: 'planned', testing: 'untested', operations: [],
    permissions: ['None beyond launching installed applications'],
    limitations: ['Most games expose no API; control is limited to launch, focus and media keys. Purchases are always blocked without approval.'],
    remainingWork: ['Launcher discovery (Steam, Epic, Xbox app)', 'Media key control', 'Tests'],
  },
  // ---------------------------------------------------------------- developer tools
  {
    id: 'vscode', name: 'Visual Studio Code', category: 'developer-tools', platforms: ['windows'],
    methods: ['local-api', 'desktop-gui'], linking: ['none'], status: 'partial', testing: 'unit',
    operations: [
      { operation: 'vscode:status', description: 'Check that VS Code is installed and its command line responds', impact: 'read' },
      { operation: 'vscode:list_extensions', description: 'List installed VS Code extensions', impact: 'read' },
      { operation: 'vscode:open_folder', description: 'Open a connected repository in VS Code', impact: 'write' },
      { operation: 'vscode:open_file', description: 'Open a file of a connected repository at a line', impact: 'write' },
    ],
    permissions: ['Visual Studio Code installed for the Windows user (or JARVIS_VSCODE_HOME)', 'The repository connected to the developer assistant with the read scope'],
    limitations: [
      'Only files inside connected repositories can be opened; secret and credential files are refused.',
      'Opening is confirmed from VS Code window titles; a custom window.title setting prevents confirmation, and the cursor line is not verified.',
      'Reading the Problems panel and running VS Code tasks need the JARVIS VS Code extension bridge (not yet built); use dev:run_script for tests and builds.',
    ],
    remainingWork: ['Extension bridge for diagnostics, tasks and commands', 'macOS and Linux CLI discovery'],
  },
  // ---------------------------------------------------------------- installed applications and system
  {
    id: 'desktop-apps', name: 'Installed desktop applications', category: 'system', platforms: ['windows'],
    methods: ['os', 'desktop-gui'], linking: ['none'], status: 'partial', testing: 'integration',
    operations: [
      { operation: 'app:inventory', description: 'Discover installed applications', impact: 'read' },
      { operation: 'app:launch', description: 'Launch a supported application', impact: 'write' },
      { operation: 'desktop:list_windows', description: 'List open windows', impact: 'read' },
      { operation: 'desktop:focus_window', description: 'Switch to an open window', impact: 'write' },
    ],
    permissions: ['Windows desktop session'],
    limitations: ['Closing applications and in-app navigation are limited to the existing allowlisted desktop operations.', 'Linux and macOS adapters are not implemented.'],
    remainingWork: ['Linux and macOS platform adapters', 'Per-app capability manifests'],
  },
  {
    id: 'ios-apps', name: 'iOS applications', category: 'system', platforms: ['ios'], methods: ['ios'], linking: [],
    status: 'blocked', testing: 'untested', operations: [], permissions: [],
    limitations: ['iOS sandboxing prevents one app from controlling others; only Shortcuts and app-provided intents are possible.'],
    remainingWork: ['Evaluate a Shortcuts-based companion'],
  },
];

export function integrationById(id: string): IntegrationDescriptor | undefined {
  return INTEGRATIONS.find((entry) => entry.id === id);
}
