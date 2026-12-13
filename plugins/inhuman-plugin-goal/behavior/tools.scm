(define (text-or value)
  (if (string? value) value ""))

(define (refusal? value)
  (and (dict? value)
       (equal? (:%plugin-surface value) "refusal")))

(define/tool 'goal__status
  :description "Read the current session goal ({:text :status :loops})."
  :expose 'tool
  :class 'read
  :input (s/object)
  :handler (lambda (input)
             (call/method 'goal 'get)))

(define/tool 'goal__complete
  :description "Mark the active session goal as completed so the round hook stops re-activating turns. Call once the objective is verified."
  :expose 'tool
  :class 'meta
  :triggers-react-loop #f
  :is-side-channel #t
  :input (s/object (s/field "summary" (s/optional (s/string)) "Short evidence or summary of how the goal was satisfied."))
  :handler (lambda (input)
             (let ((res (call/method 'goal 'complete)))
               (if (refusal? res)
                   res
                   (dict :status "completed" :summary (text-or (:summary input)))))))

(define/tool 'goal__block
  :description "Mark the active session goal as blocked (for example, waiting on user clarification or missing credentials) so control returns to the user without spending remaining rounds."
  :expose 'tool
  :class 'meta
  :triggers-react-loop #f
  :is-side-channel #t
  :input (s/object (s/field "reason" (s/string) "Why the goal cannot proceed without user input or external unblock."))
  :handler (lambda (input)
             (let ((res (call/method 'goal 'block)))
               (if (refusal? res)
                   res
                   (dict :status "blocked" :reason (:reason input))))))
