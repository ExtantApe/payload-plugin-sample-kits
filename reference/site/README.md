# Site kits code, for reference

This folder holds a cut-down copy of the code the site runs for sample kits. It is here to read while building 0.4 of the plugin. The four pieces of 0.4 it maps to:

- **(a)** pathogen lab kinds and kit holds
- **(b)** `verifyUpload` (plate uploads by file id) and shipping labels without the Shipping plugin, which the site does with its own EasyPost code
- **(c)** guardians reading a young keeper's released result
- **(d)** the returned-box scan

Nothing in here is meant to be merged as is. The files keep their site paths (`src/lib/kits/holds.ts` and so on), import site modules that are not copied, and use the site's collections and types. They have not been built, type-checked or run in this repo. Read them, then write the plugin version.

## What was left out

- The core kit module (`kits.ts`) and the Kits collection definition. They are large and tie into everything. The files here show which of their functions they call.
- Checkout, pricing and price display, seeds, the rate study, order help, preorder, refunds and agency code.
- Site tests that cover those areas, plus the large `kits.int.spec.ts`, which mixes checkout with the check-in tests. Only the tests that cover (a) to (d) are copied.
- The site's access rules: who may read and change kits, batches and lab results, and who may see a released result. They are described in prose below. The tests that mostly check those rules are left out too, and so are the guardian read cases from the release tests.
- Everything that imports the copied modules. `IMPORTERS.md` lists those files and the names they import.

## Access, in outline

The site keeps these rules in its own collection config. The plugin will need its own versions, set by the host.

- Kit staff run kits, batches and labels on their own site. Some settings are for site admins only.
- A buyer can read the kits they bought, and a keeper the kits they activated.
- A lab partner sees only its own lab's batches.
- A released result can be read by the animal's keeper, and by a young keeper's linked guardians. A guardian can read it but not change it. Lab staff and site admins can read it as well.
- Anything a rule can't decide is refused.

Several copied files import `isKitStaff` from the site's access module, which is not here. Read it as a yes or no for whether the user runs kits on that site.

## What was removed

Site configuration, data paths and private details are gone. Domains and URLs became `example.org` placeholders, API keys became made-up values, and lab, carrier and person names became generic. Task and decision numbers and notes about reviews were taken out of the comments. Environment variable names stay; their values were never copied. The shipping and EasyPost code still reads `EASYPOST_API_KEY`, `EASYPOST_API_URL` and `EASYPOST_WEBHOOK_SECRET` from the environment.

## Files

Line counts are for the copies here. A file that serves two areas is listed under its main one.

| File | Lines | Area | What it is for |
| --- | --- | --- | --- |
| `src/lib/kits/labKinds.ts` | 63 | (a) | Genomics and pathogen kinds for labs, batches and kit tests |
| `src/lib/kits/holds.ts` | 210 | (a) | Setting kits aside for a checkout or order, and releasing them |
| `src/lib/kits/status.ts` | 180 | (a) | Kit statuses and their transitions |
| `src/lib/kits/lab.ts` | 384 | (a), (d) | Lab batches, which labs a batch can go to, and `checkInKit`, the hub scan for a returned kit |
| `src/lib/kits/plateFiles.ts` | 259 | (b) | Reading a plate folder: sample names, QC report, kit codes |
| `src/lib/kits/labUploads.ts` | 524 | (b) | Previewing and saving a lab's uploaded results |
| `src/lib/kits/results.ts` | 225 | (b) | Matching result files to kits and handing them to the sequence side |
| `src/lib/kits/packing.ts` | 50 | (b) | Box planning |
| `src/lib/kits/shipmentPlan.ts` | 75 | (b) | Choosing boxes by what labels cost |
| `src/lib/kits/shippingProvider.ts` | 73 | (b) | The site's provider for the kitting plugin |
| `src/lib/kits/orderLabels.ts` | 234 | (b) | Buying outbound and return labels at order time |
| `src/lib/kits/returns.ts` | 343 | (b) | Return labels, refunds and cancellations |
| `src/lib/kits/tracking.ts` | 67 | (b) | Tracking updates from the carrier |
| `src/lib/kits/eventReturns.ts` | 306 | (b) | Returning kits in person, with no label |
| `src/lib/shipping/address.ts` | 93 | (b) | Label addresses |
| `src/lib/shipping/easypost.ts` | 171 | (b) | EasyPost calls over plain `fetch` |
| `src/lib/shipping/fakeEasyPost.ts` | 84 | (b) | A fake EasyPost for tests |
| `src/lib/shipping/notices.ts` | 85 | (b) | Tracking links and shipping notices |
| `src/lib/shipping/trackerWebhook.ts` | 63 | (b) | Checking tracker webhook signatures |
| `src/endpoints/easypostWebhook.ts` | 29 | (b) | The tracker webhook endpoint |
| `src/endpoints/returnLabels.ts` | 75 | (b) | The order screen's return label endpoint |
| `src/components/Kits/ReturnLabelsPanel.tsx` | 130 | (b) | The admin panel for return labels and refunds |
| `src/lib/kits/release.ts` | 170 | (c) | Releasing a result and telling the keeper, or a young keeper's guardians |
| `src/lib/kits/scanKind.ts` | 58 | (d) | The kit scan link kind for the Scan plugin |
| `src/lib/kits/resolveSiteScan.ts` | 20 | (d) | Resolving a scan on the site |
| `src/lib/kits/codes.ts` | 87 | (d) | Kit codes, activation secrets and the scan link |
| `src/lib/kits/barcode.ts` | 62 | (d) | Code 128 barcodes as SVG |
| `src/components/Kits/Scanner.tsx` | 289 | (d) | The camera scanning screen |
| `tests/int/kit-holds.int.spec.ts` | 278 | (a) | Holds, including the race for the last kit |
| `tests/int/lab-plate-uploads.int.spec.ts` | 339 | (b) | Plate uploads |
| `tests/int/labPlate.fixtures.ts` | 118 | (b) | A made-up plate for those tests |
| `tests/int/easypost.int.spec.ts` | 98 | (b) | The EasyPost client |
| `tests/int/kits-shipping.int.spec.ts` | 197 | (b) | Boxes, rates and shipping tiers |
| `tests/int/kit-order-labels.int.spec.ts` | 365 | (b) | Labels at order time |
| `tests/int/kit-event-returns.int.spec.ts` | 251 | (b) | Returning kits in person |
| `tests/int/lab-release.int.spec.ts` | 264 | (c) | Release and who is told |
| `tests/int/labRelease.fixtures.ts` | 56 | (c) | Made-up data for the release tests |
| `tests/int/scan-links.int.spec.ts` | 171 | (d) | Scan links and who learns what |

All test data is made up. The tests import site helpers that are not copied (`biosecurityFixture` and others).
