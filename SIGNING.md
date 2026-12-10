# Signing the Windows app

Unsigned installers work, but Windows SmartScreen shows "Windows protected your
PC" until the app builds a reputation. A code-signing certificate in your name
removes the "Unknown publisher" label and builds that reputation faster.

The release workflow (`ci/release.yml`) already signs automatically as soon as
a certificate is available. Nothing else in the code needs to change.

## Free: the Microsoft Store (recommended)

Microsoft signs MSIX apps published through the Microsoft Store for free, and
registration is free for individual developers. Store installs show no
SmartScreen warning and update through the Store.

1. Sign up at https://partner.microsoft.com/dashboard → Apps and games →
   "Individual developer (free)" with your Microsoft account.
2. New product → MSIX or PWA app → reserve the name **AGI-S**.
3. Open the product → Product management → **Product identity**. Copy
   `Package/Identity/Name` and `Package/Identity/Publisher` (starts with `CN=`).
4. In GitHub, `agi-s-desktop` repo → Settings → Secrets and variables →
   Actions → **Variables**: add `STORE_IDENTITY_NAME` and `STORE_PUBLISHER`
   with those two values.
5. Publish the desktop app as usual. The release now also contains
   `AGI-S-Store.appx`: upload that file in the Store submission (Packages).
   Privacy policy URL: https://agi-s-site.onrender.com/privacy

The direct-download installer stays unsigned unless you add a certificate
(below); the Store copy is the signed one.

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
