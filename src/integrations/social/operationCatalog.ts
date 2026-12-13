/**
 * Social platform operations: one declaration per operation, shared by the policy tool registry (risk tier and
 * approval), the integration catalog (impact) and the planner allowlist, so the three can never disagree.
 *
 * Reads of the owner's own profile and posts are 'read' (LOW risk, no approval). Anything other people can see or
 * that cannot be undone (publish, delete) is 'consequential': HIGH risk with a fresh owner approval bound to the
 * exact parameters through the PolicyGateway.
 *
 * Operations the platforms' official APIs do not allow are deliberately absent (see NOT_OFFERED).
 */
import type { SocialPlatformId } from './platforms.js';

export type SocialOperationImpact = 'read' | 'consequential';

export interface SocialOperationSpec {
  readonly operation: string;
  readonly platform: SocialPlatformId;
  readonly description: string;
  readonly impact: SocialOperationImpact;
  readonly parameters: readonly string[];
  /** The granted scopes must include one of these (checked when the platform reports granted scopes). */
  readonly scopes: readonly string[];
}

const YT = 'https://www.googleapis.com/auth/';

export const SOCIAL_OPERATIONS: readonly SocialOperationSpec[] = [
  // Instagram API with Instagram Login (business and creator accounts).
  { operation: 'instagram:profile', platform: 'instagram', impact: 'read', parameters: [], scopes: ['instagram_business_basic'],
    description: 'Read the linked Instagram professional account (username, account type, media count)' },
  { operation: 'instagram:list_media', platform: 'instagram', impact: 'read', parameters: ['limit'], scopes: ['instagram_business_basic'],
    description: 'List the account\'s recent posts and reels' },
  { operation: 'instagram:publish_media', platform: 'instagram', impact: 'consequential', parameters: ['mediaUrl', 'mediaType', 'caption'], scopes: ['instagram_business_content_publish'],
    description: 'Publish one image or reel from a public HTTPS URL with an optional caption' },
  // Facebook Pages the owner manages (personal profiles cannot be posted to by apps).
  { operation: 'facebook:profile', platform: 'facebook', impact: 'read', parameters: [], scopes: ['public_profile'],
    description: 'Read the linked Facebook account name and the Pages it manages' },
  { operation: 'facebook:list_page_posts', platform: 'facebook', impact: 'read', parameters: ['pageId', 'limit'], scopes: ['pages_read_engagement'],
    description: 'List recent posts of one managed Page' },
  { operation: 'facebook:publish_page_post', platform: 'facebook', impact: 'consequential', parameters: ['pageId', 'text'], scopes: ['pages_manage_posts'],
    description: 'Publish one text post on a managed Page' },
  { operation: 'facebook:delete_page_post', platform: 'facebook', impact: 'consequential', parameters: ['postId'], scopes: ['pages_manage_posts'],
    description: 'Delete one post from a managed Page' },
  // X API v2 (OAuth 2.0 user context).
  { operation: 'x:profile', platform: 'x', impact: 'read', parameters: [], scopes: ['users.read'],
    description: 'Read the linked X account (username, name, public counts)' },
  { operation: 'x:list_posts', platform: 'x', impact: 'read', parameters: ['limit'], scopes: ['tweet.read'],
    description: 'List the account\'s recent posts (needs a paid X API tier)' },
  { operation: 'x:publish_post', platform: 'x', impact: 'consequential', parameters: ['text'], scopes: ['tweet.write'],
    description: 'Publish one text post' },
  { operation: 'x:delete_post', platform: 'x', impact: 'consequential', parameters: ['postId'], scopes: ['tweet.write'],
    description: 'Delete one of the account\'s posts' },
  // LinkedIn (OpenID Connect sign-in + Share on LinkedIn).
  { operation: 'linkedin:profile', platform: 'linkedin', impact: 'read', parameters: [], scopes: ['profile'],
    description: 'Read the linked LinkedIn member name' },
  { operation: 'linkedin:publish_post', platform: 'linkedin', impact: 'consequential', parameters: ['text', 'visibility'], scopes: ['w_member_social'],
    description: 'Publish one text post as the member' },
  { operation: 'linkedin:delete_post', platform: 'linkedin', impact: 'consequential', parameters: ['postUrn'], scopes: ['w_member_social'],
    description: 'Delete one of the member\'s posts' },
  // YouTube Data API v3.
  { operation: 'youtube:profile', platform: 'youtube', impact: 'read', parameters: [], scopes: [`${YT}youtube.readonly`, `${YT}youtube`, `${YT}youtube.force-ssl`],
    description: 'Read the linked YouTube channel (title and public statistics)' },
  { operation: 'youtube:list_videos', platform: 'youtube', impact: 'read', parameters: ['limit'], scopes: [`${YT}youtube.readonly`, `${YT}youtube`, `${YT}youtube.force-ssl`],
    description: 'List the channel\'s recent uploads' },
  { operation: 'youtube:upload_video', platform: 'youtube', impact: 'consequential', parameters: ['file', 'title', 'description', 'privacyStatus'], scopes: [`${YT}youtube.upload`, `${YT}youtube`, `${YT}youtube.force-ssl`],
    description: 'Upload one video file from the JARVIS social outbox folder (private unless stated otherwise)' },
  { operation: 'youtube:delete_video', platform: 'youtube', impact: 'consequential', parameters: ['videoId'], scopes: [`${YT}youtube`, `${YT}youtube.force-ssl`],
    description: 'Delete one of the channel\'s videos (needs the broader youtube.force-ssl scope, not requested by default)' },
];

export const SOCIAL_OPERATION_IDS: readonly string[] = SOCIAL_OPERATIONS.map((spec) => spec.operation);

export function socialOperation(operation: string): SocialOperationSpec | undefined {
  return SOCIAL_OPERATIONS.find((spec) => spec.operation === operation);
}

/** Requested operations the official APIs do not allow, with the reason (surfaced as catalog limitations). */
export const NOT_OFFERED: Readonly<Record<SocialPlatformId, readonly string[]>> = {
  instagram: [
    'Text-only posts do not exist on Instagram; every post needs an image or video.',
    'Instagram fetches media from a public HTTPS URL; the API cannot upload a local file for images, so there is no outbox for Instagram.',
    'Deleting posts is not available: the Instagram API has no media delete endpoint.',
  ],
  facebook: [
    'Posting to or reading a personal profile timeline is not available to apps (Pages only).',
    'Image and video posts are not implemented; only text posts on Pages.',
  ],
  x: [
    'Reading posts needs a paid X API tier; the Free tier answers reads with an access-level error that JARVIS reports as such.',
    'Image and video posts are not implemented; only text posts.',
  ],
  linkedin: [
    'Listing the member\'s own posts is not available: it needs r_member_social, which LinkedIn grants only to approved partners.',
    'Image and video posts are not implemented; only text posts.',
  ],
  youtube: [
    'Deleting videos needs the youtube.force-ssl scope (full edit/delete access), which is not requested by default: add it with JARVIS_YOUTUBE_SCOPES and connect again to enable delete.',
    'Uploads from Google API projects that have not passed Google\'s audit are locked to private.',
  ],
};
