/** Types for model.mjs (plain ESM, loaded by the bridge build and by the pi add-on). */
export declare const MODEL_PREFIX: string;
/** The message with the model line in front; a model that is not `provider/id` text is left out. */
export declare function withModel(text: string, model: string | undefined): string;
export declare function parseModel(raw: unknown): { model: string | null; text: string };
export declare function switchModel(pi: { setModel(m: unknown): Promise<boolean> }, ctx: unknown, id: string | null): Promise<string>;
