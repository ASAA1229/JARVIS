/** Public surface of the language understanding layer (E3:D4.23). */
export { correct, correctWithSecondOpinion, DEFAULT_THRESHOLD } from './corrector.js';
export type { Change, ChangeReason, CorrectContext, CorrectionResult, LanguageModel, Suggestion, TermLookup } from './corrector.js';
export { CorrectionFeedback } from './feedback.js';
export type { FeedbackData, PersistentSlot } from './feedback.js';
export { TerminologyStore, TermError, UNDO_WINDOW_MS } from './terminology.js';
export type { Annotation, ExpandResult, Term, TermContext, TermFilter, TermInput, TermScope, TermStatus } from './terminology.js';
export { extractFromConversation, extractFromEpisodes, extractFromRegistry, extractFromRepoNames, extractFromText, extractRepeatedNames, initialsMatch } from './learn.js';
export { englishToJson, extractJsonText, jsonToEnglish, jsonToEnglishPolished, repairJsonText } from './jsonEnglish.js';
export type { Detail, EnglishToJsonOptions, EnglishToJsonResult } from './jsonEnglish.js';
export { coerceLoose, coerceToSchema, validateJson } from './schema.js';
export type { JsonSchema } from './schema.js';
export { createLocalLanguageModel } from './llm.js';
export { LanguageService } from './service.js';
export type { LanguageServiceOptions } from './service.js';
