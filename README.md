# n8n-bluelinky

n8n community node for Hyundai Bluelink and Kia Connect. The package includes the [BlueLinky fork](https://github.com/gerwim/bluelinky) used by the node.

Features:
- List vehicles on your account
- Get vehicle status
- Get vehicle location
- Lock / Unlock
- Start / Stop engine or climate

## Install

For a published release, enable Community Nodes in n8n and install this package:

- From n8n UI: Settings → Community Nodes → Install → enter `n8n-nodes-bluelinky`
- Or with npm in your n8n deployment:
  - npm install n8n-nodes-bluelinky

To test the EU fixes after the prerelease is published, run `npm install --save-exact n8n-nodes-bluelinky@1.2.1-alpha.1` in `~/.n8n/nodes` as the n8n user. In queue mode, use the same version on the main instance and every worker, then restart them. Select **Get Vehicle Status** to check that **Refresh EU Vehicle Status** is available and off by default.

For an unpublished build, use the tarball from `npm pack` in the [development steps](#development). Copy the tarball to the self-hosted n8n environment, then run the following as the n8n user with the actual path to the file:

```sh
mkdir -p ~/.n8n/nodes
cd ~/.n8n/nodes
npm install /path/to/n8n-nodes-bluelinky-1.2.1-alpha.1.tgz
```

Restart n8n and install the same package on any workers. The tarball includes the BlueLinky fork. Keep the n8n data directory and encryption key persistent across restarts.

## Credentials

Create or edit a **BlueLinky API** credential and select the account's region and brand.

### EU account password

1. Select **EU** and set **EU Authentication** to **Account Password**.
2. Enter the email address and password you use in the Hyundai or Kia app.
3. Enter the four-digit **PIN** for vehicle commands, including any leading zero. This is separate from your account password and any one-time verification code.
4. Save the credential and run **List Vehicles** to confirm account access. This reads the vehicle list without sending the PIN. BlueLinky verifies the PIN when a protected command needs a temporary control token.

If sign-in ends without an authorization code, check your email address and re-enter your account password in **Password or Refresh Token**. If the same login works in the app, create a new **BlueLinky API** credential and run **List Vehicles** with it. Keep the original credential until you've verified the new one. A missing code alone does not mean you have pending terms.

If the account service explicitly requests consent or interactive sign-in, check the official app for prompts. If the service rate-limits sign-in or rejects a PIN, check the app before retrying. Avoid automatic retries on vehicle commands. After correcting a vehicle PIN, save the updated credential; the existing account session can still be reused.

### Existing EU refresh tokens

**Refresh Token (Legacy)** remains the default so existing workflows can keep using the token stored in **Password or Refresh Token**. Use only a legacy refresh token in this mode. A single OneApp refresh token is insufficient to restore a OneApp session.

To switch, select **Account Password**, replace the old token with your account password, and enter your PIN. Keep the existing credential selected in the workflow. US and Canadian accounts continue to use their existing regional sign-in and PIN requirements.

### Session storage

n8n stores the EU session with the encrypted credential. The node reuses a valid session across executions and restarts, then saves replacement tokens on refresh. Changing the account, brand, password or EU authentication method invalidates the previous session. The session contains sensitive access and refresh tokens and device identifiers. It excludes the password, PIN and temporary control token. Keep the n8n encryption key and credential backups private.

If the vehicle service is unavailable just after the account tokens rotate, n8n saves the replacement account tokens. Run **List Vehicles** again when the service recovers to finish the exchange. A rejected account refresh can trigger one new password sign-in. Connection failures and rate limits leave the saved credentials in place.

Executions sharing one credential in the same process coordinate refreshes. If you run multiple workers, serialize workflows that share a credential: a rotating refresh token can be consumed only once. Use fixed credential values on older n8n releases that persist resolved expressions during refresh.

## Node usage

The node exposes the following operations:

- List Vehicles — returns VIN and basic info
- Get Vehicle Status — returns parsed status. In Europe the default is the last recorded snapshot. Enable **Refresh EU Vehicle Status** to request a live update.
- Get Location — requests current coordinates. Missing or invalid EU coordinates return `No location returned`.
- Get Odometer — returns the last recorded distance. In Europe, `value` is the reading and `unit` is the distance unit (`1` for kilometres). If the service omits the reading, the node returns `No odometer returned`.
- Lock / Unlock — remote door lock/unlock
- Start Engine/Climate — Air Control, Defrost, Temperature and Duration where supported. Enter temperatures in °C, in half-degree steps (16–30 in Europe, 16–32 in Canada and the US). The node converts US settings to °F.
- Stop Engine/Climate — stops a previous start command

Provide a VIN to select a vehicle, or use **Vehicle Index** when the VIN is empty. The index starts at 0 and defaults to the first vehicle.

### EU status and commands

**Refresh EU Vehicle Status** is off by default, including in existing workflows. Turn it on for workflows that need to wake the car. A CCS2 refresh can take about 25 seconds before the node reads the latest snapshot. Check `lastupdate` for freshness. CCS2 timestamps are UTC. The switch leaves US and Canadian status behavior unchanged.

`chassis.locked` can be `true`, `false` or `null`. Incomplete readings yield `null` unless a door is explicitly unlocked. Use `{{ $json.chassis?.locked === true }}` to test for a confirmed lock reading. Missing sensor values may be absent, and a response without vehicle state returns `No status returned`.

**List Vehicles** and **Get Odometer** make separate requests. If the list works but the odometer returns HTTP 403, the service denied access to cached vehicle status. Check that the selected vehicle shows a recent reading in the official app. The EU odometer request uses the existing session without sending your PIN or requesting a live refresh.

**Start Engine/Climate** starts climate on EU vehicles. Leave **Air Control** enabled. Omit **Duration** if the car uses a fixed duration. Unsupported settings stop the workflow before a command or PIN is sent.

The node sends each command once. Vehicles reporting protocol 0 use the vehicle access token. CCS2 vehicles and vehicles without a reported protocol require PIN authorization. A refusal stops the operation without trying a different route.

A service acknowledgement confirms acceptance only. **Lock** and **Unlock** now return `Lock request accepted` or `Unlock request accepted` under `message`. EU climate receipts include `msgId` and the available success codes. If the outcome is unknown, check the official app or the car before retrying. Leave automatic retries off for vehicle commands.

## Notes

- Availability of features depends on your vehicle, brand, region, and BlueLink service.
- Some actions may require a PIN in certain regions.
- This project is not affiliated with Hyundai/Kia/Genesis.

## Development

Use Node.js 24 for development. Check out `gerwim/bluelinky` and this repository as sibling directories named `bluelinky` and `n8n-bluelinky`. Build the fork first:

```sh
cd bluelinky
npm ci
cd ../n8n-bluelinky
npm ci
npm test
npm pack
```

`npm ci` runs the build through `prepare`. After editing the fork, run `npm run build` in each repository, starting with the fork. The node build checks that its runtime dependencies match the fork and copies the compiled library and license into `vendor/bluelinky`. The npm tarball includes that copy; an installed node does not need the sibling checkout.

`npm test` uses the package loader, request helper, credential defaults and encryption from [n8n 3.5.6](https://github.com/n8n-io/n8n/releases/tag/n8n%403.5.6) (`n8n-core` 3.5.5 and `n8n-workflow` 3.5.3). The tests simulate the database, credential save hook and manufacturer endpoints. No account is needed.

## License

MIT
