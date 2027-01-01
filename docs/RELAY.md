# Your own relay instead of Tailscale Funnel

You do not need this. Tailscale Funnel does the same job with one command. A relay is for people who want an address under their own domain, and who do not mind looking after a small server.

```
chat website ──HTTPS──> relay (your server, port 443) ──> frpc on your computer ──> Tab2Local
```

The relay looks only at the name a visitor asks for, and passes the encrypted traffic on. The key of your certificate stays on your computer, so the relay cannot read what goes through it.

You need:

- a domain whose DNS service has an API, for example Cloudflare. For the CAA record in step 5 it also has to support CAA.
- a small Linux server with its own IP address. One Oracle Cloud Always Free `VM.Standard.E2.1.Micro` with Ubuntu is enough.
- on your computer: [frp](https://github.com/fatedier/frp/releases) (only `frpc`) and [lego](https://github.com/go-acme/lego/releases) version 5. Compare the checksums that both publish.

The examples use `relay.example.com` for the relay and `files.example.com` for Tab2Local.

## 1. The server

1. Create the machine with Ubuntu, sign-in by SSH key only, and a **reserved** public IP address, so the address stays when you rebuild it.
2. In the security list of its network, allow incoming TCP 22 from your own address, and TCP 443 and 7000 from everywhere.
3. Point both names at the address in your DNS. With Cloudflare, use "DNS only", not the proxy, or Cloudflare would read the traffic.

## 2. The relay

Copy [deploy/relay.sh](../deploy/relay.sh) to the server and run it:

```
scp deploy/relay.sh ubuntu@relay.example.com:
ssh ubuntu@relay.example.com sudo bash relay.sh relay.example.com files.example.com
```

It installs frp after checking its checksum, makes a token and a certificate for the relay, opens the two ports and starts the service. Then fetch the files it made for your computer:

```
scp -r ubuntu@relay.example.com:tab2local-relay ./
cd tab2local-relay
```

`frpc.toml` in there holds the token of the relay. Whoever has it can pass off a server of their own as your address, though without your certificate. Keep the folder private.

## 3. The certificate

Run this in the `tab2local-relay` folder. lego proves to Let's Encrypt that the name is yours with a DNS record. The example is for Cloudflare, with an API token that may edit only this zone, saved in `dns-token.txt`. [Other DNS services](https://go-acme.github.io/lego/dns/) use other variables.

PowerShell:

```
$env:CLOUDFLARE_DNS_API_TOKEN_FILE = "$PWD\dns-token.txt"
lego run --path . --accept-tos --email you@example.com --dns cloudflare -d files.example.com
```

macOS and Linux:

```
export CLOUDFLARE_DNS_API_TOKEN_FILE="$PWD/dns-token.txt"
lego run --path . --accept-tos --email you@example.com --dns cloudflare -d files.example.com
```

## 4. Start

In the `tab2local-relay` folder, and in a second terminal:

```
frpc -c frpc.toml
```

```
tab2local start --url https://files.example.com
```

`tab2local doctor` then checks the address from outside, and how long the certificate is still valid.

### Renewal

A certificate lasts 90 days or less. The same lego command renews it when it is time, and does nothing before that. Let your computer run it every day, with this added at the end:

```
--deploy-hook "frpc reload -c frpc.toml"
```

frpc then reads the new certificate without dropping a connection. On Windows, put the commands of step 3 in a `renew.cmd` or `renew.ps1` and add a daily task in Task Scheduler that starts in the `tab2local-relay` folder. If a renewal fails, `tab2local doctor` warns from 14 days before the end.

## 5. Keep the relay blind

Whoever controls the server also controls what answers at your name. They could ask Let's Encrypt for a certificate of their own and then read the traffic. This DNS record stops that: only your lego account may get certificates for the name, and only through DNS.

```
files.example.com.  CAA  0 issue "letsencrypt.org; validationmethods=dns-01; accounturi=<uri>"
```

The `<uri>` is in `accounts/<server>/<email>/account.json` in the `tab2local-relay` folder. It looks like `https://acme-v02.api.letsencrypt.org/acme/acct/1234567`.

Whoever controls your DNS account can undo this. Turn on two-factor sign-in there.

## Good to know

- Approving from the phone still goes through Tailscale. The review page never goes through the relay.
- Oracle may take back Always Free machines that stay idle for a week, and a relay for one person looks idle. Then create a new one with the same reserved address, run the script again and fetch the files again.
- To update frp on the server, run a newer `relay.sh` with the same names. Your computer needs no new files.
