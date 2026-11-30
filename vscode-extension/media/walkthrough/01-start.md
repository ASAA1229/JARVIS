# Start JARVIS and create an IDE key

JARVIS for VS Code talks only to **your own JARVIS on this computer** (loopback). Nothing is sent to a cloud service unless you have authorized that in JARVIS itself.

1. Start JARVIS (`npm start` in the JARVIS repository).
2. Create an **IDE key**, either in JARVIS Studio (Learning page, "JARVIS for VS Code") or from a terminal:

```
npm run ide-key -- create vscode
```

The key is shown once. An IDE key can only chat, search approved knowledge and read the organization standards. It cannot reach devices, approvals or your other keys, and you can revoke it at any time.
