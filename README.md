# ACK Freight

Dispatch and driver-log app for ACK Freight (iOS, Android, and web). Built with Expo / React Native and Firebase.

Customers (freight forwarders and shippers) file a **trip request**: date, pickup time, from/to, and up to 10 air-waybill lines. Each line has a piece count, unit type (ULD or loose), weight, priority, and optional documents (AWB, letter of authorization, delivery order). Import-fee files can be attached once for the whole request. Those files are stored in Firebase Storage at `tripRequestDocs/{customerId}/{requestId}/...` and the request itself is a Firestore `tripRequests` document.

An **admin** (dispatch) can assign a driver to each AWB line. Unassigned lines also sit on an **open job board**. An on-duty driver can accept one; the first accept wins. A driver who was assigned directly can accept or decline. Declining puts the line back on the board and emails dispatch. Start stays disabled until the driver accepts. After start, the driver marks the freight **picked up**, then completes it with a ULD number, proof photos, and the receiver's signature. Completing writes a separate **trip log** (`trips`) and links it from the AWB line. The customer can open that proof, including the signature, from the request once a line is completed; they do not get direct access to the `trips` collection.

Submitting a request stores a **quote** from that customer's existing billing rate (`billType` / `billRate`): the trip rate once, or the kilogram rate times total weight. If there is no usable rate, the request is stored as **no quote**. The app does not invent lane prices, and editing the weight later does not change the stored quote.

Each driver has a **pay agreement** on their profile (Manage Users → Pay agreement). It can combine a percent of the quote, a flat amount by trip type (ULD/BUP, skid/loose, airport transfer), base plus per mile plus per ULD or skid, and extras for wait time, hazmat, and after hours. Rates start empty. An optional company default (Admin → Driver pay) applies only when that driver's agreement has no rates. With neither, the job says **Pay set by dispatch** and the driver cannot accept until dispatch types an amount on that request. Open-board pay is calculated for the driver who is looking, then saved when they accept. A direct assignment saves that driver's amount when dispatch assigns them. Completed trips lock the offer. An admin adjustment (with a reason) does not change the locked amount. Drivers see the dollar offer only. They cannot open an agreement, another driver's pay, or the customer's price.

Miles and drive time are stored on the request when it is created or the addresses change. That uses the Distance Matrix and Geocoding APIs when the `GOOGLE_MAPS_ROUTES_API_KEY` secret is set. If the key is missing or the call fails, the app uses a straight-line estimate and labels it approximate. The key stays on the server.

Admins also invoice a completed request through QuickBooks Online, review every driver's log, and track driver payroll (per trip or per kilogram). Payroll marks trips paid inside the app. It does not send money.

## Roles

| Role | How they get in | What they do |
| --- | --- | --- |
| Customer | Sign up in the app, or an admin creates the account and emails a password reset | File and track trip requests |
| Driver | Sign up in the app | Go on duty to accept open AWBs, accept or decline a direct assignment, start, mark picked up, and complete, or log a trip by hand. Earnings lists completed trips. |
| Admin | An existing admin promotes them in **Manage Users** | Dispatch, logs, payroll, users, each driver's pay agreement, QuickBooks |

Signup cannot grant admin. The first admin is created by signing up as a driver or customer and then setting `role` to `admin` on that `users/{uid}` document in the Firebase console (console writes bypass the security rules). After that, use Manage Users.

## 1. Install Node.js

This project needs Node.js 22 or newer. Cloud Functions run on the Node.js 22 runtime. Confirm:

```bash
node -v
npm -v
```

## 2. Create a Firebase project

The repo is wired to the Firebase project `ack-freight` (`.firebaserc`).

1. [Firebase console](https://console.firebase.google.com) → use that project (or point `.firebaserc` at another one).
2. **Authentication** → Sign-in method → enable **Email/Password**.
3. **Firestore Database** → create the database. Deploy `firestore.rules` (do not leave the database in test mode).
4. **Storage** → get started, then deploy `storage.rules`.
5. In **Project settings → General → Your apps**, register a Web app. Expo uses the Firebase Web SDK on every platform. Copy the config into `.env` (see below).
6. Deploy rules and indexes:

```bash
npm install -g firebase-tools
firebase login
firebase use ack-freight
firebase deploy --only firestore,storage
```

## 3. Configure the app

```bash
cp .env.example .env
```

Fill in the `EXPO_PUBLIC_FIREBASE_*` values from the Firebase web app config.

The trip map uses Apple Maps on iPhone and does not need a Google key. Android builds need `GOOGLE_MAPS_ANDROID_API_KEY` so `react-native-maps` can load tiles. `app.config.js` reads it at build time and does not commit a key. For EAS Build, set the same name as an [EAS secret](https://docs.expo.dev/build-reference/variables/). Restrict the key in Google Cloud to package `com.ackfreight.driverlog`.

Web live tracking uses a keyless Google Maps embed and does not need this variable. Navigate offers Apple Maps, Google Maps, and Waze, and opens the website when that app is not installed.

## 4. Install dependencies and run

```bash
npm install
npx expo install --fix
npx expo start
```

`expo install --fix` aligns native packages to the Expo SDK. To try it on a phone without a store build, use the Expo Go app and the QR code from `npx expo start`.

- `npm run web` starts the web app. Admins use the web app for payroll, driver records, deleted trips, Drivers Available, and the QuickBooks connection.
- `npm test` runs the Cloud Function unit tests and the assignment helper tests.
- `npm run test:rules` runs the Firestore rules against the emulator (Java 21 required).

## 5. How the data is stored

- **Auth.** Firebase Authentication, email and password. Each person has a `users/{uid}` document with `role` of `admin`, `driver`, or `customer`.
- **Trip requests.** `tripRequests`. The request status moves `submitted` → `assigned` → `in_progress` → `completed` → `invoiced`, or `cancelled`. Each AWB line has its own status: `submitted` (on the board), `assigned` (waiting for the driver), `accepted`, `in_progress` (started), `picked_up`, `completed`. Customers can edit route, schedule, notes, cargo (including dimensions, hazmat, and the Skid type), and files until a driver starts the request. They cannot change who is assigned or a line's status. `users.onDuty` is the driver's job-board switch.
- **Website leads.** `leads`. The public `websiteIntake` function creates a pending lead. Dispatch approves it into a trip request only when a customer account already uses that email.
- **Trip logs.** `trips`. Proof files live in Storage at `proofs/{driverId}/...`. Customers see those files only through the `getTripRequestProofs` Cloud Function, and only for logs linked from their own request.
- **Duplicate ULD numbers.** `checkDuplicateUld` and `submitTripLog` look up `tripUldKeys` (server-only). They do not scan every trip and they do not return the other driver's name. After deploying functions, run `backfillTripUldKeys` once so trips logged before the index existed are included. See the pull request notes if you are upgrading.
- **Live location.** While a driver has a started or picked-up line, the app writes a single current point to `tripRequests.driverLocations.{driverId}`. On a phone it keeps updating in the background (that needs a new store build, not an OTA update). On the web it updates while the app is open. It is not a route. Dispatch sees a warning when that point is missing or more than three minutes old.
- **Driver pay.** `driverPayAgreements/{driverId}` and `config/driverPayDefault` are admin-only, and only Cloud Functions write them. Each change is appended to `driverPayAgreementLogs` with the date and the admin. `awbPay/{requestId}_{awbIndex}` is the snapshotted offer. A driver can read only the rows where `driverId` is their own uid. Customers cannot read pay. `awbPayOverrides` and `driverPayAudit` are admin-only.

## 6. Cloud Functions

`functions/index.js` sends mail through Gmail (daily trip summary at 11:59 PM `America/New_York`, plus mail when a request is created, a driver is assigned or declines, a trip starts, freight is picked up, a trip is completed, or a trip is deleted), Expo push notifications on native, QuickBooks invoicing, user administration, website intake, and the trip-log / proof / ULD-index callables. Functions run on Node.js 22.

### Website intake (Wix)

`websiteIntake` is an HTTPS function. It creates a **pending lead**, not a trip request. It rejects every call unless `INTAKE_SHARED_SECRET` is set (or `RECAPTCHA_SECRET` is set and the body includes a token that verifies). It allows 8 requests per hour per IP.

Create the secret before the first deploy, or that deploy fails:

```bash
firebase functions:secrets:set INTAKE_SHARED_SECRET
```

Call it from **Wix Velo backend code** (a backend web module or `http-functions.js`), never from the public page, so the secret is not in the browser:

```javascript
import { fetch } from 'wix-fetch';

export async function post_freightLead(request) {
  const body = await request.body.json();
  const response = await fetch('https://us-central1-ack-freight.cloudfunctions.net/websiteIntake', {
    method: 'post',
    headers: {
      'Content-Type': 'application/json',
      'x-ack-intake-secret': 'THE_SECRET',
    },
    body: JSON.stringify({
      contactName: body.contactName,
      email: body.email,
      from: body.from,
      to: body.to,
      tripDate: body.tripDate,       // optional, YYYY-MM-DD
      pickupTime: body.pickupTime,   // optional, HH:mm
      notes: body.notes,
      phone: body.phone,
      awbNumber: body.awbNumber,
      qtyPieces: body.qtyPieces,
      type: body.type,               // Loose, Skid, or a ULD type
      kilograms: body.kilograms,
      lengthIn: body.lengthIn,
      widthIn: body.widthIn,
      heightIn: body.heightIn,
      hazmat: body.hazmat,
      unNumber: body.unNumber,
      hazmatClass: body.hazmatClass,
    }),
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || 'Intake failed');
  }
  return payload;
}
```

Required fields are `contactName`, `email`, `from`, and `to`. A successful call returns `{ id, status: "pending" }`. Dispatch approves or dismisses the lead in the app. Approval fails until a customer user exists with that email. Optional reCAPTCHA: set the function environment variable `RECAPTCHA_SECRET` and send `recaptchaToken` in the JSON body.

One-time email setup:

1. Turn on 2-Step Verification for the sending Google account and create an [app password](https://myaccount.google.com/apppasswords).
2. Store it as secrets (the CLI prompts; the values are not written into the repo):

```bash
firebase functions:secrets:set GMAIL_USER
firebase functions:secrets:set GMAIL_APP_PASSWORD
```

3. Deploy functions (from the repo root, after `npm install` inside `functions/`):

```bash
cd functions && npm install && cd ..
firebase deploy --only functions
```

QuickBooks uses separate secrets (`QB_PROD_CLIENT_ID`, `QB_PROD_CLIENT_SECRET`, and the sandbox pair). An admin connects the company from the Dispatch screen on the web app. The OAuth redirect is `https://us-central1-ack-freight.cloudfunctions.net/quickbooksOAuthCallback`.

To test the nightly summary without waiting, open Cloud Scheduler, find `sendDailyTripSummary`, and click **Run now**.

### Kope inbound AWBs

Kope's tablero publishes a read-only JSON feed of inbound air waybills. A scheduled function, `syncKopeInboundAwbs`, pulls it every 15 minutes. It opens a **Requested** pickup when `pickup_needed` is true (and the AWB is not `delivered`), or when `pickup_needed` is missing and the status is `arriving` or `arrived`. An AWB with `pickup_needed: false`, or a status of `picked_up`, `at_kope`, or `delivered`, is not turned into a new trip — that freight is already on a truck or at Kope. An AWB already on a trip request or a trip log is never created again, including AWBs typed in by hand. Dashes and spaces do not matter (`369-11818682` and `36911818682` are one AWB).

Imported trips are billed to the customer account named **KOPE LOGISTICS** (spacing and dashes are ignored). Pickup is the airline, or `pickup_location` when the feed has one. Delivery is KOPE LOGISTICS. AWBs for the same airline and arrival day share a trip, up to 10 per trip. The feed's `client` (IVI Logistics, Temu, …) is stored on the AWB so that company can be told apart; it is not the billed account. Lines are Loose. No quote is stored.

While a synced trip is still untouched, a new feed `version` updates pieces, weight, and the pickup time. Assigning a driver, or editing the pieces, time, route, or note, freezes that trip. The sync never cancels or deletes a trip. Freight already `picked_up`, `at_kope`, or `delivered` is not turned into a new Requested trip.

The sync stays **off** until an admin turns it on in **Settings → Kope inbound AWBs**. Each run is written to `kopeFeedRuns` and the latest counts are shown there (created, updated, skipped).

The API key is a Cloud Functions secret. It is not in the repo. Create it before deploying functions, or that deploy fails. The CLI prompts for the value; do not put the key in the command, in `.env`, or in git:

```bash
firebase functions:secrets:set KOPE_FEED_API_KEY
```

Then deploy functions and rules (rules let admins read the run log), and publish the website so Settings and Track AWBs are on the web app:

```bash
firebase deploy --only functions,firestore:rules
npm run deploy:web
```

To run a sync without waiting 15 minutes, open Cloud Scheduler, find `syncKopeInboundAwbs`, and click **Run now**. Turn the switch on first. There must be exactly one customer account named KOPE LOGISTICS.

Customers see **Track AWBs** on their home screen: requested, assigned, to pickup, loaded / in transit, delivered. A customer sees the trips on their own account. An end customer (IVI, Temu, …) sees only AWBs whose feed client matches their account name, and only if an admin created that customer account. Neither view shows a quote or a billing rate.

Pickups show up on the existing Trips screen in the current iOS build, because they are ordinary trip requests. The Track AWBs screen and the Settings switch are new JavaScript. The website gets them from `npm run deploy:web`. An iPhone on TestFlight gets them from a new build (`npx eas-cli build --platform ios --profile production`, then `npx eas-cli submit --platform ios --profile production`) or from an EAS Update after functions are deployed. Do not publish an update until functions and rules are deployed.

## 7. Web hosting

`npm run deploy:web` exports the Expo web bundle and deploys Firebase Hosting for project `ack-freight`. Do that only when you mean to publish. The legal pages in `legal/` are copied into the hosting output.

## 8. Store builds and TestFlight

Store binaries are built with [EAS Build](https://docs.expo.dev/build/introduction/) (`npx eas-cli build`). `eas.json` has a preview profile and a production profile. Set `GOOGLE_MAPS_ANDROID_API_KEY` in the build environment before building Android. Camera, photo library, and background location are native permission changes, so they need a new iOS build. An OTA update cannot add them.

The driver app is meant to run on iPhone. Camera and photo-library prompts use `NSCameraUsageDescription` and `NSPhotoLibraryUsageDescription`. The app does not record audio, so it does not ask for the microphone. While a trip is started or picked up, the app asks for location While Using first, then Always. Always keeps sharing in the background and shows the blue location indicator. If the driver stays on While Using, sharing continues only while the app is open.

Push uses an Expo push token. Expo delivers that token to Apple through the APNs key stored in EAS. The new-job notification includes that driver's pay. A simulator cannot receive it. The iPhone build has to be installed from TestFlight or an internal install.

### TestFlight (production)

This needs an Apple Developer account that can manage bundle id `com.ackfreight.driverlog` and App Store Connect app `6809931321`, plus EAS access for owner `victor.abreu13`.

1. `npx eas-cli login`
2. Upload the APNs key once, if it is not already on this project: `npx eas-cli credentials -p ios`. Choose the production profile, then Push Notifications, and upload the Apple `.p8` key (Key ID and Team ID). Without that key, iPhones do not get new-job pushes.
3. Build the store binary:

```bash
npx eas-cli build --platform ios --profile production
```

4. When the build finishes, send it to App Store Connect (the production submit profile already has `ascAppId` `6809931321`):

```bash
npx eas-cli submit --platform ios --profile production
```

5. In App Store Connect → the app → TestFlight, wait until the build finishes processing. Internal testers (people on the App Store Connect team) can install it immediately. An external group needs a short Beta App Review the first time.

### Internal install (registered devices)

The preview profile is an ad hoc iOS build, not TestFlight. Each iPhone has to be registered first:

```bash
npx eas-cli device:create
npx eas-cli build --platform ios --profile preview
```

Open the install link from the EAS build page on that iPhone. Android preview is still an APK (`eas.json` `android.buildType`).

OTA updates (`eas update`) ship JavaScript changes to installs that already include `expo-updates`. Do not publish an update until the matching Cloud Functions and security rules are deployed.
