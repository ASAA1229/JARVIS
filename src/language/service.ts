/**
 * LanguageService: the one object the chat pipeline (or the routes) holds. It wires the corrector, the
 * terminology store and the feedback store together and keeps persistence in encrypted files.
 */
import { EncryptedJsonFile } from '../memory/encryptedJsonFile.js';
import { correct, correctWithSecondOpinion, type CorrectContext, type CorrectionResult, type LanguageModel } from './corrector.js';
import { CorrectionFeedback, type FeedbackData } from './feedback.js';
import { englishToJson, jsonToEnglish, jsonToEnglishPolished, type Detail, type EnglishToJsonOptions, type EnglishToJsonResult } from './jsonEnglish.js';
import { createLocalLanguageModel } from './llm.js';
import { TerminologyStore, type ExpandResult, type TermFile } from './terminology.js';

export interface LanguageServiceOptions {
  /** Owner control token + base path give encrypted persistence. Without them the service is in-memory. */
  ownerControlToken?: string;
  basePath?: string;
  /** Test seam; the default is the local-only Ollama adapter. */
  model?: LanguageModel;
}

export class LanguageService {
  readonly terms: TerminologyStore;
  readonly feedback: CorrectionFeedback;
  private readonly model: LanguageModel;

  constructor(options: LanguageServiceOptions = {}) {
    const persistent = Boolean(options.ownerControlToken && options.basePath);
    this.terms = new TerminologyStore(persistent ? new EncryptedJsonFile<TermFile>(`${options.basePath}.language-terms`, options.ownerControlToken!, 'jarvis-language-terms') : undefined);
    this.feedback = new CorrectionFeedback(persistent ? new EncryptedJsonFile<FeedbackData>(`${options.basePath}.language-feedback`, options.ownerControlToken!, 'jarvis-language-feedback') : undefined);
    this.model = options.model ?? createLocalLanguageModel();
  }

  private context(project?: string, extra: Partial<CorrectContext> = {}): CorrectContext {
    return { terms: this.terms, feedback: this.feedback, ...(project ? { project } : {}), ...extra };
  }

  /** Pure deterministic correction using approved terms and learned feedback. */
  correct(text: string, options: { project?: string; threshold?: number } = {}): CorrectionResult {
    return correct(text, this.context(options.project, options.threshold !== undefined ? { threshold: options.threshold } : {}));
  }

  /** Deterministic correction with a local-model second opinion for ambiguous words in short text. */
  correctWithModel(text: string, options: { project?: string; useModel?: boolean } = {}, signal?: AbortSignal): Promise<CorrectionResult> {
    return correctWithSecondOpinion(text, this.context(options.project), options.useModel === false ? undefined : this.model, signal);
  }

  recordFeedback(from: string, to: string, accepted: boolean): void {
    if (accepted) this.feedback.accept(from, to); else this.feedback.reject(from, to);
  }

  expand(text: string, project?: string, record = false): ExpandResult {
    return this.terms.expand(text, project ? { project } : {}, { record });
  }

  jsonToEnglish(value: unknown, options: { detail?: Detail; name?: string; polish?: boolean } = {}, signal?: AbortSignal): Promise<{ text: string; polished: boolean }> {
    if (options.polish) return jsonToEnglishPolished(value, this.model, options, signal);
    return Promise.resolve({ text: jsonToEnglish(value, options), polished: false });
  }

  englishToJson(text: string, options: EnglishToJsonOptions = {}): Promise<EnglishToJsonResult> {
    return englishToJson(text, this.model, options);
  }
}
