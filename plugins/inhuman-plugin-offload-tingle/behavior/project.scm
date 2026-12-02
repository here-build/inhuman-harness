;; Project memory state reducer and search adapter for cross-plugin Scheme consumers (e.g. fusion).
;; Retains all cited facts; search scans every retained fact with no 800-char blanking cap.
(define/reducer
  :initial (lambda () (dict :body "" :facts '() :revision 0 :citation ""))
  :reduce (lambda (state action)
            (if (equal? (:type action) "put")
                (let ((entry (dict :text (:text action) :citation (:citation action))))
                  (dict :body (:text action)
                        :facts (append (:facts state) (list entry))
                        :revision (+ (:revision state) 1)
                        :citation (:citation action)))
                state)))

(define/method 'get-memory
  :kind 'query
  :input (s/object)
  :output (s/string)
  :handler (lambda (input state) (:body state)))

(define (entry-matches-query? entry query)
  (let ((text (string-downcase (:text entry)))
        (q (string-downcase query)))
    (if (string-contains? text q)
        #t
        (let ((tokens (filter (lambda (tok) (>= (string-length tok) 3))
                              (string-tokenize q))))
          (if (empty? tokens)
              #f
              (some (lambda (tok) (string-contains? text tok)) tokens))))))

(define (matched-facts facts query)
  (let ((items (if (list? facts) facts '())))
    (filter (lambda (entry) (entry-matches-query? entry query)) items)))

(define/method 'search
  :kind 'query
  :input (s/object (s/field "query" (s/string)))
  :output (s/string)
  :handler (lambda (input state)
             (let ((query (:query input)))
               (if (equal? query "")
                   ""
                   (let ((hits (matched-facts (:facts state) query)))
                     (if (empty? hits)
                         ""
                         (string-join (map (lambda (entry) (:text entry)) hits) "\n")))))))

(define/method 'put-memory
  :kind 'command
  :input (s/object (s/field "text" (s/string)) (s/field "citation" (s/string)))
  :output (s/string)
  :handler (lambda (input state)
             (if (equal? (:citation input) "")
                 (refuse "citation required — call put-memory again with citation set to the file the text came from")
                 (begin
                   (state/propose (dict :type "put"
                                        :text (:text input)
                                        :citation (:citation input)))
                   (:text input)))))
