#!/usr/bin/env python3
"""Tiny local server for the VESC PWA. Usage: python serve.py [--port 8080]

PC:     http://localhost:8080
Mobile: http://<LAN-IP>:8080  (same Wi-Fi)

Note: Web Bluetooth / Web Serial / service workers need a secure context. `localhost` counts as
secure; a plain http://<LAN-IP> does not. On the phone use one of:
  - chrome://flags/#unsafely-treat-insecure-origin-as-secure  -> add http://<LAN-IP>:8080
  - `adb reverse tcp:8080 tcp:8080` over USB, then open http://localhost:8080 on the phone
  - serve over HTTPS (e.g. a tunnel) or deploy to any HTTPS host
"""
import argparse
import http.server
import socket
import socketserver


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".json": "application/json",
        ".webmanifest": "application/manifest+json",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8080)
    port = ap.parse_args().port
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.ThreadingTCPServer(("0.0.0.0", port), Handler) as srv:
        print(f"PC:    http://localhost:{port}")
        print(f"Movil: http://{lan_ip()}:{port}  (ver nota sobre contexto seguro en serve.py)")
        try:
            srv.serve_forever()
        except KeyboardInterrupt:
            print("\nBye")


if __name__ == "__main__":
    main()
