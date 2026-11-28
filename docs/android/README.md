# Android console

Path: `android-app`. Application id `com.mobilecloud.node`. Kotlin 2.0.21. `compileSdk` 35. `minSdk` is API 30.

The app signs in to the web console. `MainActivity` does not provision a node and does not start the Rust engine.

```powershell
Set-Location android-app
.\gradlew.bat :app:assembleDebug :app:lintDebug
```

`assembleDebug` produces a debug APK. `installDebug` needs a device. Release signing uses `scripts/build-and-sign-apk.sh` and a keystore you already have. Do not invent a keystore password.

Manifest facts: `allowBackup` is false. Cleartext is false in `res/xml/network_security_config.xml`. The launcher is the exported activity. The terminal service and the widgets are not exported.

Network screens in the app call the same stored-record API as the web console. They do not publish DNS.

The native PTY bridge is in the tree for a device build. This console client does not start that engine from the launcher.
