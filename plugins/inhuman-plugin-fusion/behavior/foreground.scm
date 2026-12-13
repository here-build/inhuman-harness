;; One note per round. The plan and a granted memory read are fused here.
;; This program does not subscribe to offload, and it does not stand on a
;; tool-argument path, so it registers no guard.
(hook/round
  :post (lambda (round)
          (let ((plan (call/method 'plan 'get)))
            (when (and (equal? (:status plan) "active") (> (:steps plan) 0))
              (let ((hit (call/method 'offload 'search :query (:text plan)))
                    (remaining (max 0 (- (:steps plan) 1))))
                (call/method 'plan 'advance)
                (let ((header (string-append
                                "Active session plan ("
                                (number->string remaining)
                                " step(s) left): "
                                (:text plan)))
                      (footer "\nKeep advancing this plan. When finished, call (plan__complete) in scheme_repl; if blocked on user input, call (plan__block :reason \"...\")."))
                  (if (equal? hit "")
                      (self/notify 'activating (string-append header footer))
                      (begin
                        (call/method 'plan 'recall :text hit)
                        (self/notify 'activating
                                     (string-append header "\n" hit footer))))))))))

(hook/round
  :post-fail (lambda (round failure)
               (let ((plan (call/method 'plan 'get)))
                 (when (not (equal? (:status plan) "none"))
                   (call/method 'plan 'block)))))
