# Web DOM backend (D19)

Separate Chrome DevTools Protocol backend for web pages. It exposes real DOM
structure, CSS selectors, synthetic clicks and typing, instead of the flattened
UIA tree.

## Launch

```powershell
chrome.exe --remote-debugging-port=9222 --user-data-dir=$env:TEMP\dsh-cdp
node backend/web/server.mjs
```

`DSH_WEB_CDP` overrides the default `http://127.0.0.1:9222`.

## Protocol

One JSON object per line on stdin; one JSON response per line on stdout.

| request | result |
| --- | --- |
| `{"id":1,"method":"pages"}` | `pages: [{id,title,url}]` |
| `{"id":2,"method":"dom","params":{"selector":"body","depth":4}}` | `dom: {tag,id,cls,role,name,x,y,w,h,children}` |
| `{"id":3,"method":"click","params":{"selector":"#submit"}}` | `clicked`, `x`, `y` |
| `{"id":4,"method":"type","params":{"selector":"input","text":"hi"}}` | `typed`, `chars` |
| `{"id":5,"method":"eval","params":{"expression":"document.title"}}` | `value` |
| `{"id":6,"method":"shutdown"}` | `{bye:true}` |

Errors: `{ok:false, code, message}` (`WEB_ERROR`, `NO_PAGE`, `SELECTOR_NOT_FOUND`,
`CDP_CONNECT_FAILED`, `CDP_TIMEOUT`, `BAD_JSON`, `UNKNOWN_METHOD`).