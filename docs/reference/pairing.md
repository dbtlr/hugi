# Browser pairing

A browser must be paired before Hugi shows it anything but the pairing page. You run a command on
the Mac that runs Hugi, and enter the code it prints in the browser.
To do it, see [Pair a browser](../guides/pair.md).

## Command

Run `hugi pair` as the user who runs the service. The browsers and codes are
[files in that user's home directory](#stored-files).

| Command | Result |
| --- | --- |
| `hugi pair` | Creates a code. Prints the code, the address to open, and when the code expires. |
| `hugi pair --list` | Lists the paired browsers: ID, name, when each was paired, and when it was last used. |
| `hugi pair --remove <id>` | Ends one pairing. The browser's next request gets the pairing page. |

`hugi pair` needs [web settings](configuration.md#web-origin), which give the
address. The other two forms need no configuration. `--list` and `--remove`
cannot be used together. An ID that no paired browser has gives exit code 1.
Add `--format json` for structured output.

## Codes

A code is eight characters, shown as `K7QM-D2XP`. It holds 40 random bits.
It uses digits and capital letters without `I`, `L`, `O`, and `U`. The page
ignores case, spaces, and hyphens. It reads `I` and `L` as `1`, and `O` as `0`.

A code works once and expires after 10 minutes. A new code does not cancel an
earlier one.

The page's script stops a second send, so a double-click does not use up a right
code. Pairing also works in a browser that runs no script.

Ten wrong codes within 10 minutes stop all pairing for 10 minutes. A used or
expired code counts as wrong. During the stop, Hugi refuses every code, even a
right one. Hugi cannot tell visitors apart behind a proxy, so the limit is one
count for all of them. Paired browsers keep working. A restart of the service
clears the count.

## Paired browsers

A browser stays paired until you remove it or it goes unused for 90 days.
Hugi records its last use to within an hour.

The name comes from the browser's own description of itself, for example
`Safari on iPhone`. It is a label only. If Hugi does not recognize the
browser or the device, the name says `Unknown browser` or `unknown device`.

Hugi keeps the pairing in a cookie. Scripts cannot read it. A link from
another site, such as **Details** on GitHub, sends it, but a POST form on
another site does not. The cookie lasts 90 days from the last recorded use.

The cookie depends on the address the browser used to pair.

| Address | Cookie |
| --- | --- |
| Starts with `https` | `__Host-hugi`, sent over HTTPS only. |
| Starts with `http` | `hugi`. Anyone who can read the traffic can copy it. |

A browser sends a cookie for `127.0.0.1` or `localhost` to every port on that
host, so another local web server can receive it. Each host needs its own
pairing.

If you change `web.url` from `http` to `https` on the same host, a browser
paired before stays paired with the `hugi` cookie. Remove that browser and pair
it again to give it the cookie for HTTPS.

## Stored files

Hugi keeps pairings in `~/.local/state/hugi/pairing`. Only the user can read it.
The path does not follow `XDG_STATE_HOME`. A terminal can set that variable when
the service does not, and `hugi pair` must find the service's files.

```text
pairing/
|-- codes/<hash>.json      One unused code, and when it expires
`-- browsers/<hash>.json   One browser, its name, and when it was paired
```

A file name is the SHA-256 hash of the code or of the cookie's value. Hugi
stores neither value. A browser file's modification time is its last use.
Deleting a browser file ends that pairing. The file of a browser that went
unused for 90 days stays, but the browser is no longer paired.

Hugi refuses a file it cannot read or that has invalid contents. A code in
such a file does not work, and a browser in one is not paired. `--list` warns
about a browser file. `hugi pair` warns about a code file.
