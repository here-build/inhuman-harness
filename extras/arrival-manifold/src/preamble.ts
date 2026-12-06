// arrival-manifold/preamble — Pure-Scheme session preamble installed into ManifoldEnv.scope on open.
//
// Each binding addresses a verified cross-model failure observed in live multi-model evals:
// - `sort`: supports Scheme lambda comparators ( sync or async),
//   both `(sort xs cmp)` (SRFI-95) and `(sort cmp xs)` (R6RS/Clojure) orders, 1-arg default
//   ascending `(sort xs)`, and 3-arg SRFI-95 `(sort xs cmp key)`. Fast-paths native
//   comparators directly to Arrival's built-in sort and preserves vector vs list + provenance.
// - `list-sort`: R6RS standard alias for `sort`.
// - `sort-by`: key-extracted stable merge sort tolerating all unambiguous argument orders.
// - `take` / `drop`: order-tolerant wrappers accepting both `(take xs n)` and `(take n xs)`.
// - `apply`: converts a trailing vector argument (common because JSON arrays arrive as vectors)
//   via `vector->list` instead of crashing with `list->array: can't convert improper list`.
// - `delete-duplicates`: adds SRFI-1 optional 2nd equality predicate `(delete-duplicates xs [=])`.
// - `symbol->string`: passes through strings (Arrival prints strings unquoted in EDN) and raises
//   a clean Scheme error instead of a raw JS TypeError on non-symbol inputs.
// - `keyword?` / `keyword->string` / `string->keyword`: standard Scheme keyword reflection over
//   Arrival's `:foo` keyword-symbols (keeping `(symbol? :foo)` true).

import { exec, type EnvCapability, type LexicalScope, type RunContext } from "@here.build/arrival";

export interface PreambleBinding {
  readonly name: string;
  readonly requires?: readonly string[];
  readonly code: string;
}

export interface ManifoldPreambleEnv {
  capabilities: readonly EnvCapability[];
  config: Record<string, unknown>;
  runCtx: RunContext;
  scope: LexicalScope;
}

const SORT_PREAMBLE = `
(define sort
  (let ((native-sort sort))
    (define (seq? x)
      (or (list? x) (vector? x)))
    (define (split-at xs k)
      (let loop ((rest xs) (i k) (acc (quote ())))
        (if (= i 0)
            (cons (reverse acc) rest)
            (loop (cdr rest) (- i 1) (cons (car rest) acc)))))
    (define (default-lt a b)
      (cond
        ((and (number? a) (number? b)) (< a b))
        ((and (string? a) (string? b)) (string<? a b))
        ((and (symbol? a) (symbol? b)) (string<? (symbol->string a) (symbol->string b)))
        ((and (boolean? a) (boolean? b)) (and (not a) b))
        (else #f)))
    (define (native-cmp? f)
      (or (eq? f <) (eq? f >) (eq? f <=) (eq? f >=)
          (eq? f string<?) (eq? f string>?) (eq? f string<=?) (eq? f string>=?)))
    (define (merge xs ys cmp acc)
      (cond
        ((null? xs) (append (reverse acc) ys))
        ((null? ys) (append (reverse acc) xs))
        ((cmp (car ys) (car xs)) (merge xs (cdr ys) cmp (cons (car ys) acc)))
        (else (merge (cdr xs) ys cmp (cons (car xs) acc)))))
    (define (msort-len xs n cmp)
      (if (<= n 1)
          xs
          (let* ((mid (quotient n 2))
                 (halves (split-at xs mid)))
            (merge
              (msort-len (car halves) mid cmp)
              (msort-len (cdr halves) (- n mid) cmp)
              cmp
              (quote ())))))
    (define (sort-seq seq cmp)
      (cond
        ((native-cmp? cmp) (native-sort seq cmp))
        ((vector? seq)
         (let ((lst (vector->list seq)))
           (list->vector (msort-len lst (length lst) cmp))))
        (else
         (msort-len seq (length seq) cmp))))
    (lambda (a . rest)
      (cond
        ((null? rest)
         (if (seq? a)
             (sort-seq a default-lt)
             (error "sort: expected a list or vector")))
        ((null? (cdr rest))
         (let* ((b (car rest))
                (norm
                  (cond
                    ((seq? a) (cons a b))
                    ((seq? b) (cons b a))
                    (else #f))))
           (if norm
               (sort-seq (car norm) (cdr norm))
               (native-sort a b))))
        ((null? (cddr rest))
         (let ((b (car rest))
               (c (cadr rest)))
           (if (seq? a)
               (let* ((was-vec (vector? a))
                      (lst (if was-vec (vector->list a) a))
                      (keyed (map (lambda (x) (cons (c x) x)) lst))
                      (sorted-keyed (msort-len keyed (length keyed) (lambda (p1 p2) (b (car p1) (car p2)))))
                      (out (map cdr sorted-keyed)))
                 (if was-vec (list->vector out) out))
               (error "sort: 3-argument form expects (sort sequence less? key)"))))
        (else
         (error "sort: expected 1 to 3 arguments"))))))
`.trim();

const LIST_SORT_PREAMBLE = `
(define (list-sort a b)
  (sort a b))
`.trim();

const SORT_BY_PREAMBLE = `
(define sort-by
  (let ()
    (define (seq? x)
      (or (list? x) (vector? x)))
    (define (default-lt a b)
      (cond
        ((and (number? a) (number? b)) (< a b))
        ((and (string? a) (string? b)) (string<? a b))
        ((and (symbol? a) (symbol? b)) (string<? (symbol->string a) (symbol->string b)))
        ((and (boolean? a) (boolean? b)) (and (not a) b))
        (else #f)))
    (lambda (a b . rest)
      (cond
        ((null? rest)
         (let* ((norm
                  (cond
                    ((seq? a) (cons a b))
                    ((seq? b) (cons b a))
                    (else #f))))
           (if (not norm)
               (error "sort-by: expected a list or vector")
               (sort (car norm) default-lt (cdr norm)))))
        ((null? (cdr rest))
         (let* ((c (car rest))
                (norm
                  (cond
                    ((seq? a) (list a b c))
                    ((seq? b) (list b a c))
                    ((seq? c) (list c a b))
                    (else #f))))
           (if (not norm)
               (error "sort-by: expected a list or vector")
               (sort (car norm) (caddr norm) (cadr norm)))))
        (else
         (error "sort-by: expected 2 or 3 arguments"))))))
`.trim();

const TAKE_PREAMBLE = `
(define take
  (let ((native-take take))
    (lambda (a b)
      (if (and (number? a) (not (number? b)))
          (native-take b a)
          (native-take a b)))))
`.trim();

const DROP_PREAMBLE = `
(define drop
  (let ((native-drop drop))
    (lambda (a b)
      (if (and (number? a) (not (number? b)))
          (native-drop b a)
          (native-drop a b)))))
`.trim();

const APPLY_PREAMBLE = `
(define apply
  (let ((native-apply apply))
    (define (split-last xs)
      (if (null? (cdr xs))
          (cons (quote ()) (car xs))
          (let ((rest (split-last (cdr xs))))
            (cons (cons (car xs) (car rest)) (cdr rest)))))
    (lambda (fn . args)
      (if (null? args)
          (native-apply fn)
          (let* ((split (split-last args))
                 (prefix (car split))
                 (tail (cdr split))
                 (tail-list (if (vector? tail) (vector->list tail) tail)))
            (if (list? tail-list)
                (native-apply fn (append prefix tail-list))
                (error "apply: last argument must be a list or vector")))))))
`.trim();

const DELETE_DUPLICATES_PREAMBLE = `
(define delete-duplicates
  (let ((native-dd delete-duplicates))
    (define (contains? x xs eq-fn)
      (cond
        ((null? xs) #f)
        ((eq-fn x (car xs)) #t)
        (else (contains? x (cdr xs) eq-fn))))
    (define (dedup xs eq-fn seen acc)
      (cond
        ((null? xs) (reverse acc))
        ((contains? (car xs) seen eq-fn) (dedup (cdr xs) eq-fn seen acc))
        (else (dedup (cdr xs) eq-fn (cons (car xs) seen) (cons (car xs) acc)))))
    (lambda (xs . rest)
      (cond
        ((null? rest) (native-dd xs))
        ((null? (cdr rest))
         (let ((eq-fn (car rest)))
           (cond
             ((eq? eq-fn equal?) (native-dd xs))
             ((vector? xs)
              (list->vector (dedup (vector->list xs) eq-fn (quote ()) (quote ()))))
             ((list? xs)
              (dedup xs eq-fn (quote ()) (quote ())))
             (else (native-dd xs)))))
        (else
         (error "delete-duplicates: expected 1 or 2 arguments"))))))
`.trim();

const SYMBOL_TO_STRING_PREAMBLE = `
(define symbol->string
  (let ((native-s2s symbol->string))
    (lambda (x)
      (cond
        ((symbol? x) (native-s2s x))
        ((string? x) x)
        (else (error "symbol->string: expected a symbol or string"))))))
`.trim();

const KEYWORD_PRED_PREAMBLE = `
(define keyword?
  (let ((s2s symbol->string))
    (lambda (x)
      (and (symbol? x)
           (let ((s (s2s x)))
             (and (> (string-length s) 1)
                  (char=? (string-ref s 0) #\\:)))))))
`.trim();

const KEYWORD_TO_STRING_PREAMBLE = `
(define keyword->string
  (let ((kw? keyword?)
        (s2s symbol->string))
    (lambda (x)
      (if (kw? x)
          (let ((s (s2s x)))
            (substring s 1 (string-length s)))
          (error "keyword->string: expected a keyword")))))
`.trim();

const STRING_TO_KEYWORD_PREAMBLE = `
(define (string->keyword s)
  (if (and (string? s) (> (string-length s) 0))
      (if (char=? (string-ref s 0) #\\:)
          (if (> (string-length s) 1)
              (string->symbol s)
              (error "string->keyword: expected a non-empty keyword name"))
          (string->symbol (string-append ":" s)))
      (error "string->keyword: expected a non-empty string")))
`.trim();

export const MANIFOLD_PREAMBLE_BINDINGS: readonly PreambleBinding[] = [
  { name: "sort", code: SORT_PREAMBLE },
  { name: "list-sort", requires: ["sort"], code: LIST_SORT_PREAMBLE },
  { name: "sort-by", requires: ["sort"], code: SORT_BY_PREAMBLE },
  { name: "take", code: TAKE_PREAMBLE },
  { name: "drop", code: DROP_PREAMBLE },
  { name: "apply", code: APPLY_PREAMBLE },
  { name: "delete-duplicates", code: DELETE_DUPLICATES_PREAMBLE },
  { name: "symbol->string", code: SYMBOL_TO_STRING_PREAMBLE },
  { name: "keyword?", requires: ["symbol->string"], code: KEYWORD_PRED_PREAMBLE },
  { name: "keyword->string", requires: ["keyword?", "symbol->string"], code: KEYWORD_TO_STRING_PREAMBLE },
  { name: "string->keyword", code: STRING_TO_KEYWORD_PREAMBLE },
];

/**
 * Install the manifold Scheme preamble into an opened `ManifoldEnv` scope.
 * Any binding whose name collides with a bare registered host tool (or whose
 * prerequisite binding was skipped due to collision) is skipped cleanly.
 * Returns the list of binding names actually installed.
 */
export async function installManifoldPreamble(
  env: ManifoldPreambleEnv,
  reservedNames: ReadonlySet<string> = new Set(),
): Promise<readonly string[]> {
  const installed: string[] = [];
  const installedSet = new Set<string>();
  const chunks: string[] = [];
  for (const binding of MANIFOLD_PREAMBLE_BINDINGS) {
    if (reservedNames.has(binding.name)) continue;
    if (binding.requires?.some((dep) => !installedSet.has(dep))) continue;
    chunks.push(binding.code);
    installed.push(binding.name);
    installedSet.add(binding.name);
  }
  if (chunks.length === 0) return installed;
  await exec(chunks.join("\n\n"), {
    capabilities: env.capabilities,
    config: env.config,
    scope: env.scope,
    runCtx: env.runCtx,
  });
  return installed;
}
