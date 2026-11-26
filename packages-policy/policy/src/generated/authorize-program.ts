/* eslint-disable prettier/prettier -- generated from authorize.scm by scripts/embed-authorize.mjs */
// Do not edit by hand.
export const AUTHORIZE_PROGRAM_SOURCE = ";; Dist authorization. The document is the command or the path.\n;; allow runs. #f and deny do not.\n(decide/choose \"Is this call authorized?\"\n  (list (list \"allow\" \"authorized\") (list \"deny\" \"not authorized\")))\n";
