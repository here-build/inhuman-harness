{
  "kind": "choice",
  "context": "goal",
  "action": [
    {
      "kind": "action",
      "op": "plugin/method",
      "name": "Set goal",
      "params": {
        "plugin": "goal",
        "method": "set",
        "args": "{\"loops\": 32}",
        "field": "text",
        "input": ""
      }
    }
  ],
  "choices": [
    {
      "kind": "choice",
      "name": "status",
      "description": "Show the current session goal",
      "action": [
        {
          "kind": "action",
          "op": "plugin/method",
          "params": {
            "plugin": "goal",
            "method": "get"
          }
        }
      ]
    },
    {
      "kind": "choice",
      "name": "clear",
      "description": "Drop the session goal",
      "action": [
        {
          "kind": "action",
          "op": "plugin/method",
          "params": {
            "plugin": "goal",
            "method": "clear"
          }
        }
      ]
    }
  ]
}
