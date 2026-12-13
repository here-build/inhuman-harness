(define (text-or value)
  (if (string? value) value ""))

(define (refusal? value)
  (and (dict? value)
       (equal? (:%plugin-surface value) "refusal")))

(define/tool 'plan__status
  :description "Read the current session plan ({:text :status :steps :recall})."
  :expose 'tool
  :class 'read
  :input (s/object)
  :handler (lambda (input)
             (call/method 'fusion 'get)))

(define/tool 'plan__complete
  :description "Mark the active session plan as done so the round hook stops re-activating turns."
  :expose 'tool
  :class 'meta
  :triggers-react-loop #f
  :is-side-channel #t
  :input (s/object (s/field "summary" (s/optional (s/string)) "Optional summary of completed plan work."))
  :handler (lambda (input)
             (let ((res (call/method 'fusion 'complete)))
               (if (refusal? res)
                   res
                   (dict :status "done" :summary (text-or (:summary input)))))))

(define/tool 'plan__block
  :description "Mark the active session plan as blocked (for example, awaiting user input) so control returns to the user."
  :expose 'tool
  :class 'meta
  :triggers-react-loop #f
  :is-side-channel #t
  :input (s/object (s/field "reason" (s/string) "Why the plan cannot proceed without user input or external unblock."))
  :handler (lambda (input)
             (let ((res (call/method 'fusion 'block)))
               (if (refusal? res)
                   res
                   (dict :status "blocked" :reason (:reason input))))))
