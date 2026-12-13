/**
 * Official OAuth 2.0 sign-in configuration for the social networks JARVIS can link (authorization code flow on the
 * platform's own page; PKCE S256 wherever the platform supports it). No platform here allows phone-number login for
 * third-party apps, and JARVIS never scrapes or automates their websites.
 *
 * The owner registers a developer app per platform and supplies its client id/secret through environment variables
 * (JARVIS_<PLATFORM>_CLIENT_ID / JARVIS_<PLATFORM>_CLIENT_SECRET, see .env.example) or the owner-only client route,
 * which keeps them in the encrypted local secret store. Default scopes are the narrowest that cover the operations in
 * operationCatalog.ts (identify the account, read its own posts, publish); the owner may change them with
 * JARVIS_<PLATFORM>_SCOPES (space separated), e.g. to add YouTube's youtube.force-ssl for video deletion.
 */

export type SocialPlatformId = 'instagram' | 'facebook' | 'x' | 'linkedin' | 'youtube';

/** Meta Graph API version used for Facebook endpoints (each version is supported for about two years). */
export const META_GRAPH_VERSION = 'v23.0';

export interface OAuthPlatform {
  readonly id: SocialPlatformId;
  readonly name: string;
  readonly envPrefix: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly scopes: readonly string[];
  readonly scopeSeparator: ' ' | ',';
  /** Send an S256 code_challenge (the platform supports PKCE). */
  readonly pkce: boolean;
  /** How the client authenticates at the token endpoint. */
  readonly clientAuth: 'basic' | 'body';
  /** False when a public client (PKCE, no secret) is acceptable. */
  readonly secretRequired: boolean;
  /** Code exchange as a GET with query parameters (Meta Graph) instead of a form POST. */
  readonly tokenRequestMethod: 'POST' | 'GET';
  readonly extraAuthorizeParams?: Readonly<Record<string, string>>;
  /** Cheap authenticated read that proves the token works (Bearer). */
  readonly verifyUrl: string;
  /** Short-lived to long-lived token upgrade (Meta platforms). */
  readonly longLived?: 'instagram' | 'facebook';
  /** standard: refresh_token grant; instagram: ig_refresh_token; none: reconnect when it expires. */
  readonly refresh: 'standard' | 'instagram' | 'none';
  readonly revoke?: { readonly url: string; readonly style: 'form-token' | 'form-token-client' | 'bearer-delete' };
  /** Google OAuth 2.0 device authorization endpoint, where offered. */
  readonly deviceCodeUrl?: string;
  /** Plain-language registration hint returned with not_configured status. */
  readonly setupHint: string;
}

export const OAUTH_PLATFORMS: Readonly<Record<SocialPlatformId, OAuthPlatform>> = {
  instagram: {
    id: 'instagram', name: 'Instagram', envPrefix: 'JARVIS_INSTAGRAM',
    authorizeUrl: 'https://www.instagram.com/oauth/authorize',
    tokenUrl: 'https://api.instagram.com/oauth/access_token',
    scopes: ['instagram_business_basic', 'instagram_business_content_publish'], scopeSeparator: ',',
    pkce: false, clientAuth: 'body', secretRequired: true, tokenRequestMethod: 'POST',
    verifyUrl: 'https://graph.instagram.com/me?fields=user_id,username',
    longLived: 'instagram', refresh: 'instagram',
    // Instagram has no token revocation endpoint: the owner removes the app in Instagram settings.
    setupHint: 'Create a Meta app with the "Instagram API with Instagram Login" product (business or creator account) and register the JARVIS redirect URI.',
  },
  facebook: {
    id: 'facebook', name: 'Facebook', envPrefix: 'JARVIS_FACEBOOK',
    authorizeUrl: `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`,
    tokenUrl: `https://graph.facebook.com/${META_GRAPH_VERSION}/oauth/access_token`,
    // Page scopes need Meta App Review for anyone who is not an admin/developer/tester of the owner's app.
    scopes: ['public_profile', 'pages_show_list', 'pages_read_engagement', 'pages_manage_posts'], scopeSeparator: ',',
    pkce: false, clientAuth: 'body', secretRequired: true, tokenRequestMethod: 'GET',
    verifyUrl: `https://graph.facebook.com/${META_GRAPH_VERSION}/me?fields=id`,
    longLived: 'facebook', refresh: 'none',
    revoke: { url: `https://graph.facebook.com/${META_GRAPH_VERSION}/me/permissions`, style: 'bearer-delete' },
    setupHint: 'Create a Meta app with Facebook Login (and the Pages use case for posting) and add the JARVIS redirect URI under Valid OAuth Redirect URIs.',
  },
  x: {
    id: 'x', name: 'X (Twitter)', envPrefix: 'JARVIS_X',
    authorizeUrl: 'https://x.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access'], scopeSeparator: ' ',
    pkce: true, clientAuth: 'basic', secretRequired: false, tokenRequestMethod: 'POST',
    verifyUrl: 'https://api.x.com/2/users/me',
    refresh: 'standard',
    revoke: { url: 'https://api.x.com/2/oauth2/revoke', style: 'form-token-client' },
    setupHint: 'In the X developer portal enable OAuth 2.0 for the app (Native App = public client, or Web App with a secret) and add the JARVIS callback URI.',
  },
  linkedin: {
    id: 'linkedin', name: 'LinkedIn', envPrefix: 'JARVIS_LINKEDIN',
    authorizeUrl: 'https://www.linkedin.com/oauth/v2/authorization',
    tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
    // w_member_social comes with the self-serve "Share on LinkedIn" product.
    scopes: ['openid', 'profile', 'w_member_social'], scopeSeparator: ' ',
    pkce: false, clientAuth: 'body', secretRequired: true, tokenRequestMethod: 'POST',
    verifyUrl: 'https://api.linkedin.com/v2/userinfo',
    // Refresh tokens are issued only to approved partner apps; others reconnect after about 60 days.
    refresh: 'standard',
    revoke: { url: 'https://www.linkedin.com/oauth/v2/revoke', style: 'form-token-client' },
    setupHint: 'Create a LinkedIn app, add the "Sign In with LinkedIn using OpenID Connect" and "Share on LinkedIn" products and register the JARVIS redirect URL.',
  },
  youtube: {
    id: 'youtube', name: 'YouTube', envPrefix: 'JARVIS_YOUTUBE',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['https://www.googleapis.com/auth/youtube.readonly', 'https://www.googleapis.com/auth/youtube.upload'], scopeSeparator: ' ',
    pkce: true, clientAuth: 'body', secretRequired: true, tokenRequestMethod: 'POST',
    extraAuthorizeParams: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
    verifyUrl: 'https://www.googleapis.com/youtube/v3/channels?part=id&mine=true',
    refresh: 'standard',
    revoke: { url: 'https://oauth2.googleapis.com/revoke', style: 'form-token' },
    deviceCodeUrl: 'https://oauth2.googleapis.com/device/code',
    setupHint: 'In Google Cloud Console enable the YouTube Data API v3, configure the OAuth consent screen and create a Desktop (browser sign-in) or "TVs and Limited Input" (device code) client.',
  },
};

export const SOCIAL_PLATFORM_IDS = Object.keys(OAUTH_PLATFORMS) as SocialPlatformId[];

export function isSocialPlatformId(value: string): value is SocialPlatformId {
  return Object.hasOwn(OAUTH_PLATFORMS, value);
}
