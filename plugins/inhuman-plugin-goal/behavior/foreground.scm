(hook/round
  :post (lambda (round)
          (let ((goal (call/method 'goal 'get)))
            (when (and (equal? (:status goal) "active") (> (:loops goal) 0))
              (let ((remaining (max 0 (- (:loops goal) 1))))
                (call/method 'goal 'tick)
                (self/notify 'activating
                  (string-append
                    "Active session goal ("
                    (number->string remaining)
                    " continuation round(s) left): "
                    (:text goal)
                    "\nKeep advancing toward this goal. When satisfied, call (goal__complete :summary \"...\") in scheme_repl; if blocked on user input or an external blocker, call (goal__block :reason \"...\").")))))))

(hook/round
  :post-fail (lambda (round failure)
               (let ((goal (call/method 'goal 'get)))
                 (when (not (equal? (:status goal) "none"))
                   (call/method 'goal 'block)))))
