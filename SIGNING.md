# Signing the Windows app

Unsigned installers work, but Windows SmartScreen shows "Windows protected your
PC" until the app builds a reputation. A code-signing certificate in your name
removes the "Unknown publisher" label and builds that reputation faster.

The release workflow (`ci/release.yml`) already signs automatically as soon as
a certificate is available. Nothing else in the code needs to change.

## What a certificate costs and who can get one

- **Azure Artifact Signing** (cheapest, about US$10 a month) is currently open
  to individual developers only in the USA and Canada, so it is not an option
  for an individual in India yet.
- **An OV code-signing certificate** from a certificate authority (for example
  Certum, Sectigo, SSL.com, GlobalSign) works from India. Expect a yearly fee and
  an identity check with your ID documents. Since 2023 these keys live on a
  hardware token or the authority's cloud service, not in a downloadable file.

## Turning it on

If your certificate can be exported as a `.pfx` file:

1. In GitHub, open the `agi-s-desktop` repository → Settings → Secrets and
   variables → Actions.
2. Add `WIN_CSC_LINK`: the `.pfx` file encoded as base64
   (PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("cert.pfx"))`).
3. Add `WIN_CSC_KEY_PASSWORD`: the certificate's password.
4. Publish the desktop app as usual. The next installer is signed.

If your certificate is cloud-only (SSL.com eSigner, Certum SimplySign and
similar), the authority gives a signing command; that command goes in place of
the secrets above as a custom `sign` step in `package.json` → `build.win.sign`.

Auto-update keeps working either way: installed copies update from GitHub
Releases whether or not the installer is signed.
