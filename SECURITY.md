# Security

PeekFile stands between AI apps and your files, so a hole in it matters. Please report one privately: on the GitHub page of this project, open **Security** and choose **Report a vulnerability**. Do not open a public issue.

Say which version you used, what you did and what happened. A short script helps most.

Only the newest version gets fixes. [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) says what PeekFile protects, what it does not, and which limits are known.

If you think someone has access who should not, run `peekfile revoke --all`, then `peekfile stop`. With Tailscale this also turns the public address off. Turn off any other tunnel yourself.
