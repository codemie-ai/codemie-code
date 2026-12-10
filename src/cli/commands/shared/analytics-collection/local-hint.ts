/**
 * The fix of the local folder's install as the commands name it: the line the team lead shared, never the bare
 * command, which refuses without a target. Kept free of imports: the status and doctor commands load it.
 */

/** The `codemie analytics sync install` line a lead shares. */
export const LEAD_INSTALL_LINE = 'the `codemie analytics sync install` line your team lead shared';

// ponytail: a hint naming `codemie proxy connect` or `disconnect` is rewritten by its text; a new hint form there needs
// its own local wording.
const PROXY_CONNECT_STEP = /(?:if it should use CodeMie, )?(?:run(?: this inside that project)?: )?`?codemie proxy (?:dis)?connect[^\n`;)]*`?/g;

/** On the local folder, a step that names `codemie proxy connect` or `disconnect` names the lead's install line. */
export function localHint(text: string): string {
  return text.replace(PROXY_CONNECT_STEP, `run ${LEAD_INSTALL_LINE}`);
}

