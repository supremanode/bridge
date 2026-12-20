// Block S04: a message to a live pi window can name the model it should run on. The bridge puts one line in front
// of the text (`__SUPREMA_MODEL__ <provider>/<id>`); the add-on takes it off and switches the window with pi.setModel
// before it delivers the text. Nothing here ever blocks a message: a model that is unknown, unauthenticated or already
// active only produces a one-line note.
export const MODEL_PREFIX = "__SUPREMA_MODEL__";

/** The message with the model line in front. A model that is not `provider/id` text is left out. */
export function withModel(text, model) {
  if (typeof model !== "string" || !/^[\w.-]+\/[\w.~:/@+-]+$/.test(model)) return text;
  return `${MODEL_PREFIX} ${model}\n${text}`;
}

/** { model, text } for a message that may start with the model line; model is null when it does not. */
export function parseModel(raw) {
  const text = String(raw ?? "");
  if (!text.startsWith(MODEL_PREFIX + " ")) return { model: null, text };
  const nl = text.indexOf("\n");
  const model = text.slice(MODEL_PREFIX.length + 1, nl < 0 ? undefined : nl).trim();
  return { model: /^[\w.-]+\/[\w.~:/@+-]+$/.test(model) ? model : null, text: nl < 0 ? "" : text.slice(nl + 1) };
}

/**
 * Switches the window to `id` (`provider/model`). Resolves to a note that says what happened, never rejects.
 * `ctx.model` is the window's active model; `ctx.modelRegistry.find(provider, id)` the catalogue lookup.
 */
export async function switchModel(pi, ctx, id) {
  if (!id) return "no model asked";
  const at = id.indexOf("/");
  const provider = id.slice(0, at);
  const name = id.slice(at + 1);
  const current = ctx && ctx.model;
  if (current && current.provider === provider && current.id === name) return "already on that model";
  try {
    const found = ctx && ctx.modelRegistry && ctx.modelRegistry.find ? ctx.modelRegistry.find(provider, name) : null;
    if (!found) return `this window does not know the model ${id}; it keeps its own`;
    const ok = await pi.setModel(found);
    return ok === false ? `no sign-in for ${provider}; the window keeps its own model` : `switched to ${id}`;
  } catch (e) {
    return `could not switch to ${id}: ${e && e.message ? e.message : e}`;
  }
}
