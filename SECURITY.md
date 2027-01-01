# Security

Tab2Local stands between AI apps and your files, so a hole in it matters. Please report one privately: on the GitHub page of this project, open **Security** and choose **Report a vulnerability**. Do not open a public issue.

Say which version you used (`npm ls -g tab2local` shows it), what you did and what happened. A short script helps most.

Only the newest version gets fixes. [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) says what Tab2Local protects, what it does not, and which limits are known.

If you think someone has access who should not, run `tab2local revoke --all`, which disconnects every chat website and ends every reading link. If you approve from a phone, run `tab2local phone --off` too. Then run `tab2local stop`. With Tailscale this also turns the public address off. Turn off any other tunnel yourself.
