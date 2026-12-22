/**
 * Thinking-level variants of Gemini 4 models in Antigravity CLI's gateway mode.
 *
 * agy changes effort (`/effort`, the gauge in `/model`) only between ids of the same model
 * that differ by a level suffix, so a Gemini 4 model is listed once per level
 * (`gemini-4-carbon-low`, `-medium`, `-high`). For such an id agy sends the gateway the
 * base id (`gemini-4-carbon`) with the level as `reasoning_effort`. Other models' ids reach
 * the gateway as listed, so they get no variants; agy sends no effort for `-xhigh`.
 */

/** Medium first: agy defaults to the first listed id, as it does for a bare `--model gemini-4-carbon`. */
const GEMINI_4_EFFORTS = ['medium', 'low', 'high'];

const GEMINI_4_ID = 'gemini-4-[a-z]+';
const GEMINI_4_MODEL = new RegExp(`^${GEMINI_4_ID}$`);
const GEMINI_4_VARIANT = new RegExp(`^(${GEMINI_4_ID})-(?:${GEMINI_4_EFFORTS.join('|')})$`);

/** Each Gemini 4 id becomes one id per thinking level, in place; other ids are kept. */
export function withGeminiEffortVariants(modelIds: string[]): string[] {
  return modelIds.flatMap((id) =>
    GEMINI_4_MODEL.test(id) ? GEMINI_4_EFFORTS.map((effort) => `${id}-${effort}`) : [id],
  );
}

/** The CodeMie catalog id of a model agy names: a Gemini 4 variant without its level suffix. */
export function toCatalogModelId(modelId: string): string {
  return modelId.replace(GEMINI_4_VARIANT, '$1');
}
