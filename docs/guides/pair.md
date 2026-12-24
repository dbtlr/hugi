# Pair a browser

Hugi shows its pages only to paired browsers. Pair each browser once.
You need [web settings](../reference/configuration.md#web-origin) and a running
[service](service.md).

1. On the Mac that runs Hugi, run this command as the service's user.

   ```sh
   hugi pair
   ```

   ```text
   Code:    K7QM-D2XP
   Open:    https://hugi.example.ts.net/pair
   Expires: in 10 minutes. It works once.
   ```

2. In the browser, open the address. You can also open any **Details** link.
3. Enter the code. Select **Pair browser**.

The browser continues to the page you opened. If the page says that the code is
wrong or has expired, run `hugi pair` again for a new one. After too many wrong
codes, wait 10 minutes first.

## Remove a browser

List the paired browsers. Then remove one by its ID.

```sh
hugi pair --list
hugi pair --remove 3f9a1c07
```

If you lose a device, remove its browser. The removal takes effect on the
browser's next request. No restart is needed.

[Codes, limits, and stored files](../reference/pairing.md)
