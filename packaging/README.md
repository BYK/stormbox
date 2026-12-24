# Android and Windows packages

[PWABuilder](https://www.pwabuilder.com/) can wrap a deployed Stormbox as an
Android or Windows app. The app opens Attention and shares the site's browser
cache and Web Push subscription.

`android/pwabuilder.json` and `windows/pwabuilder.json` are templates for the
PWABuilder requests. The settings below fill in what differs per deployment.
Set them in the environment or in `.env.production`, which Git ignores.

| Setting | Example | Used for |
| --- | --- | --- |
| `APP_ORIGIN` | `https://webmail.example.com` | Both |
| `ANDROID_PACKAGE_ID` | `com.example.stormbox` | Android |
| `ANDROID_CERT_FINGERPRINTS` | `AB:CD:…` | Android link file |
| `WINDOWS_PACKAGE_ID` | `Example.Stormbox` | Windows |
| `WINDOWS_PUBLISHER_NAME` | `Example` | Windows |
| `WINDOWS_PUBLISHER_ID` | `CN=Example` | Windows |

```bash
npm run package:config            # both platforms
npm run package:config -- android # one platform
```

The filled-in requests are written to `packaging/out/`.

## Android

Sign the APK with the distribution keystore. `ANDROID_CERT_FINGERPRINTS` is the
SHA-256 fingerprint of the certificate that signed it. Separate several with
commas. For a Play-distributed build, use the Play App Signing certificate.

When it is set, `npm run build` adds `/.well-known/assetlinks.json` to the site.
Android checks that file before it opens the app without browser controls. Keep
signing keys outside the repository.

## Windows

To preview the package, extract the PWABuilder sideload ZIP and run
`install.ps1` with Windows PowerShell. The preview uses Microsoft Edge Stable.
Store distribution requires a separate Microsoft Store submission.
