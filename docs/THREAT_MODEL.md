# Threat model

What PeekFile protects: the files in shared folders cannot change without your approval, unless you turned on automatic approval for a folder, and nothing outside those folders can be read.

## Who can do what

| Who | Can | Cannot |
|---|---|---|
| An AI app you connected | List, search and read shared folders. Read the output of commands that you started with `peekfile run`. Propose changes, if the folder allows it. Withdraw a waiting change | Delete or run anything. Approve, share a folder, or turn on automatic approval. Write, except through a proposal that you or your setting let pass. Open files that look like secrets. Leave a shared folder |
| Someone on the internet | Open the sign-in page. Register one of the known chat websites | Read anything. Connect without a pairing code from your computer. Reach the review page |
| Another device of your Tailscale account | Open the PIN page | See or approve a change without the PIN. Even with it: make pairing codes, share a folder, give the AI more rights, or end a pause |
| Another account in your tailnet | See that the page exists. Try PINs until you have used yours | Anything after that |
| Your own relay, if you use one | See when and from where someone connects. Slow down or stop the traffic | Read it, as long as the CAA record in docs/RELAY.md is in place |
| You, on this computer | Everything | |

## How

- **Two processes.** The one that talks to AI apps and the internet does not contain the code that writes files. A test checks this on every change. The review page runs in the other one, on its own port, and refuses requests that came through a tunnel, except from Tailscale Serve once you turned phone review on.
- **Approval covers exact content.** It is bound to a hash of the paths, the old text and the new text. If a file changed in the meantime, nothing is written.
- **Automatic approval** is off until you turn it on for a folder, on the review page of this computer. The process that talks to the AI has no code for it. It covers changes proposed after that moment, uses the same checks as an approval by hand, and can be undone. Turning it off counts at once, also for changes that are in line. Hidden characters, what looks like a key, and known files that make other tools run code still wait for you.
- **Pause all AI** makes every request of every AI fail, in all processes at once, and holds automatic approval. It can be pressed on the phone too, but only this computer can resume.
- **The public address** is used only after you typed yes once, or gave it with `--url`, and leads only to the port of PeekFile. Tailscale keeps it on as long as PeekFile runs and drops it when PeekFile ends, also after a crash. PeekFile has its port before the address goes on, so no other program can be behind it. This is for Tailscale only: another tunnel stays on until you turn it off, and would then lead to whatever uses the port.
- **Running without a terminal.** `peekfile autostart on` adds PeekFile to your startup apps in Windows. Connected chats can then reach the shared folders whenever you are signed in. It is off until you run that command, and Windows lists it under Startup apps.
- **Who made a change.** For a chat website, the name comes from the address that was checked at sign-in. A program on this computer chooses its own name, so it can call itself "claude-code" without being that. It cannot pass as a website.
- **Sharing on the page** works only on this computer, for the same reasons as the switch for automatic approval. The part that lists folders outside the shared ones is not in the process that talks to the AI, and a test checks that. It shows names of folders only, and refuses network paths before it opens them, because Windows would send your sign-in to such a server. The same places as in the terminal cannot be shared.
- **Command output.** Only you start a command. PeekFile keeps the output only if you ran it in a shared folder, and shows it only while that folder is shared. Known token formats, private keys, passwords in addresses such as `postgres://me:…@host`, the values of environment variables with secret names, and your user name in paths are taken out before it is stored. A line is stored only when it is complete, so the first half of a key is never shown. On Windows, `peekfile run` stops if the folder holds a file with the name of the command, because `cmd.exe` would run that file.
- **One guard for every path.** It resolves links and short names first, and then checks the real path against the folder and the list of secret names.
- **Pairing.** Only chat websites on a fixed list can register, so the result of a sign-in cannot go to a stranger. Every connection needs a new code, which works once and for two minutes.
- **Tokens** are random, stored as hashes, last one hour, and are looked up on every request, so Disconnect works at once. A renewal token that is used again later ends the connection.
- **Phone review** needs a device of your Tailscale account and a PIN. After five wrong PINs there is a wait of 15 minutes. A new PIN signs out every device.
- **Pages have no JavaScript**, and everything from outside is escaped. Characters that you could not see are shown as marks.
- **Logs** hold names, paths and results, never file content, tokens, codes or PINs.

## What it does not protect from

- **The AI provider.** Everything the AI reads goes there.
- **Other tools in the same chat.** They can pass on what the AI read. A text in a file can try to talk the AI into it. Share narrow folders.
- **Approving without reading.** Files that make other tools run code are marked and come first, but you decide.
- **A bad change in a folder with automatic approval.** Nobody reads it first. Source code is applied there, and an editor, a dev server or a test runner may run it at once, with all the rights of your account. The list of files that wait goes by name and cannot be complete. It also does not see that a link elsewhere, such as `.claude`, leads to an ordinary folder that the AI may change. A chat can also fill the disk that way. Undo brings the file back, but not what the code did.
- **Programs under your own account.** They can change files, and PeekFile's data, without PeekFile.
- **A program that swaps a folder for a link** in the moment between check and write. Node.js cannot fully rule this out on Windows. Do not share folders that untrusted programs write to.
- **Secrets in ordinary files and in command output.** Names and known patterns are found, a password in `notes.txt` or one that a test prints is not. In command output, values of environment variables shorter than 8 characters and changed forms such as Base64 are not found either.
- **A flood from many computers.** It can slow the sign-in page or push out a sign-in that is under way. It gives no access.

## Reviews

Two independent reviews by separate AI agents, which attacked the running code and were not told what to expect, on 31 December 2026: the local parts of 0.1 (12 defects) and sign-in over the internet (7 defects, none of which gave a stranger access). All were fixed except one, which `docs/DECISIONS.md` lists as a known limit. A third review of the same kind, on 1 January 2027, attacked automatic approval and the theme setting. It found 9 defects. None let a chat turn automatic approval on, write outside a shared folder or overwrite later work, but too few files waited for the user, and changes in line were still applied after it was turned off. Eight were fixed, and the ninth is the link above. The fixes were tested, but not reviewed again. A fourth review of the same kind, also on 1 January 2027, attacked what a chat can reach in the parts that came after that: the project map, reading several files, and command output. It found 10 defects, all fixed. The worst were keys that stayed readable in command output, and requests that kept the program busy for seconds. No chat could leave a shared folder or start a command. The new parts of the review page were checked for correctness by another agent, which found 6 defects, all fixed. Two mattered most: undoing a session also undid changes that the page had not listed, and another device in your tailnet could try more than five PINs. That second check did not play an attacker, so **sharing on the page has not been attacked by a reviewer yet.** **No person outside the project has reviewed PeekFile yet.**
