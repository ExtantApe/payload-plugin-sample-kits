# Importers

For each copied module, the site files that import it, with the names they import. The importers are listed, not copied. Paths are from the site repository (the `dev` branch) and match the folder layout here. Dynamic imports are marked. Files listed under tests are the site tests that load the module.

## `src/components/Kits/ReturnLabelsPanel.tsx`

- `src/app/(payload)/admin/importMap.js`: {ReturnLabelsPanel as ReturnLabelsPanel_b73f765df6a7bc68bed12069203c1ef0}

## `src/components/Kits/Scanner.tsx`

- `src/app/(frontend)/kits/batches/BatchForms.tsx`: {Scanner}
- `src/app/(frontend)/kits/packing/[id]/PackOrder.tsx`: {Scanner}
- `src/app/(frontend)/kits/scan/StaffScanner.tsx`: {Scanner}
- `src/app/(frontend)/settings/tests/activate/ActivateForm.tsx`: {Scanner}

## `src/endpoints/easypostWebhook.ts`

- `src/payload.config.ts`: {easypostWebhook}
- `tests/int/kits.int.spec.ts`: {easypostWebhook}

## `src/endpoints/returnLabels.ts`

- `src/payload.config.ts`: {cancelReturnLabelsEndpoint, orderReturnLabelsEndpoint}

## `src/lib/kits/barcode.ts`

- `src/app/(frontend)/kits/labels/page.tsx`: {code128SVG}
- `tests/int/kits.int.spec.ts`: {code128Values, code128SVG}

## `src/lib/kits/codes.ts`

- `src/app/(frontend)/kits/actions.ts`: {parseTracking}
- `src/app/(frontend)/kits/labels/page.tsx`: {normalizeKitCode}
- `src/app/(frontend)/settings/tests/KitProgress.tsx`: {trackingLink}
- `src/app/(frontend)/settings/tests/activate/page.tsx`: {normalizeKitCode}
- `src/app/(frontend)/settings/tests/kits/[code]/page.tsx`: {normalizeKitCode}
- `src/collections/Kits/index.ts`: {normalizeKitCode, normalizeLotNumber}
- `src/lib/biosecurity/labEntry.ts`: {normalizeKitCode}
- `src/lib/kits/kits.ts`: {activationLink, codesInRange, hashSecret, lotForCode, newSecret, normalizeKitCode, normalizeLotNumber, normalizeSecret, secretMatches}
- `src/lib/kits/lab.ts`: {normalizeKitCode}
- `src/lib/kits/problems.ts`: {normalizeKitCode}
- `src/lib/kits/returns.ts`: {normalizeKitCode}
- `tests/int/kits.int.spec.ts`: {activationLink, codesInRange, parseTracking, trackingLink, hashSecret, lotForCode, newSecret, normalizeKitCode, normalizeSecret, secretMatches}
- `tests/int/scan-links.int.spec.ts`: {activationLink}

## `src/lib/kits/eventReturns.ts`

- `src/app/(frontend)/kits/page.tsx`: {eventDay, expectedAtEvents}
- `src/app/(frontend)/settings/tests/actions.ts`: {dropOffOffer, eventDay}
- `src/app/(frontend)/settings/tests/orders/[id]/page.tsx`: {eventDay, type ReturnAtEvent, type ReturnAtState, returnAtState}
- `src/endpoints/kits.ts`: {noticeEventReturns}
- `src/lib/kits/checkout.ts`: {checkDropOff, type DropOffSource, type ReturnAtEvent, snapshotOf}
- `src/lib/kits/kits.ts`: inPersonText (dynamic import)
- `src/lib/kits/returns.ts`: releaseForMail (dynamic import)
- `src/plugins/eventsSite.ts`: (dynamic import)
- `tests/int/kit-event-returns.int.spec.ts`: {checkDropOff, dropOffOffer, type DropOffSource, expectedAtEvents, noticeDateChanged, noticeEventReturns, returnAtState}

## `src/lib/kits/holds.ts`

- `src/lib/kits/checkout.ts`: holdForOrder (dynamic import)
- `src/lib/kits/kits.ts`: holdForOrder (dynamic import)
- `src/lib/kits/kits.ts`: unpackedHold (dynamic import)
- `src/lib/store/checkout.ts`: extendHold (dynamic import)
- `src/lib/store/paymentFailed.ts`: releaseHold (dynamic import)
- `src/plugins/ecommerce.ts`: holdWhenPackable (dynamic import)
- `src/plugins/ecommerce.ts`: releaseClosedOrderHolds (dynamic import)
- `tests/int/kit-holds.int.spec.ts`: holdForOrder (dynamic import)

## `src/lib/kits/lab.ts`

- `src/app/(frontend)/kits/actions.ts`: {batchKit, checkInKit, createBatch, shipBatch, unbatchKit}
- `src/app/(frontend)/kits/batches/[id]/page.tsx`: {batchKits, getBatch, panelsOf}
- `src/app/(frontend)/lab/actions.ts`: {confirmBatchReceived}
- `src/app/(frontend)/lab/page.tsx`: {labsFor, panelsOf}
- `src/lib/biosecurity/labEntry.ts`: {BatchDoc, LabDoc} (type)
- `src/lib/kits/labUploads.ts`: {MARKER_OF}
- `src/lib/kits/results.ts`: {canUseLab, canUseLabFor, type BatchDoc, type LabDoc}
- `src/lib/kits/seed.ts`: {batchKit, checkInKit, confirmBatchReceived, createBatch, shipBatch}
- `src/lib/kits/seedLight.ts`: {createBatch}
- `tests/int/kits.int.spec.ts`: {batchKit, canUseLab, checkInKit, confirmBatchReceived, createBatch, shipBatch, unbatchKit}
- `tests/int/lab-files-read.int.spec.ts`: {batchKit, createBatch}
- `tests/int/lab-plate-uploads.int.spec.ts`: {batchKit, createBatch}
- `tests/int/organizations.int.spec.ts`: {confirmBatchReceived, labsFor}

## `src/lib/kits/labKinds.ts`

- `src/app/(frontend)/kits/batches/BatchForms.tsx`: {TestKind} (type)
- `src/app/(frontend)/kits/batches/[id]/page.tsx`: {batchKindOf}
- `src/app/(frontend)/kits/batches/page.tsx`: {batchKindOf, labKinds}
- `src/app/(frontend)/lab/page.tsx`: {batchKindOf, batchKindWhere, kindOfKitTest, labKinds, labTypeOf, type TestKind}
- `src/app/(frontend)/settings/tests/kits/[code]/page.tsx`: {PATHOGEN_KIT_TEST}
- `src/collections/Files.ts`: {labKinds}
- `src/collections/Kits/index.ts`: {LAB_TYPE_OPTIONS, TEST_KIND_OPTIONS}
- `src/lib/biosecurity/labEntry.ts`: {batchKindOf, labHandles, PATHOGEN_KIT_TEST}
- `src/lib/kits/lab.ts`: {batchKindOf, kindOfKitTest, labHandles, type TestKind}
- `src/lib/kits/results.ts`: {batchKindWhere, kindOfKitTest}

## `src/lib/kits/labUploads.ts`

- `src/app/(frontend)/api/lab/results/route.ts`: {keepPlateFile, receiveSample, type UploadFile}
- `src/app/(frontend)/kits/actions.ts`: {linkHeld, rejectHeld}
- `src/app/(frontend)/kits/lab-files/page.tsx`: {uploadsForStaff, type LabUploadRow}
- `src/app/(frontend)/lab/page.tsx`: {labUploadsFor, type LabUploadRow}
- `src/lib/biosecurity/labEntry.ts`: {completeBatchIfDone}
- `src/lib/kits/seed.ts`: {receiveResult}
- `src/lib/kits/seedLight.ts`: {receiveResult}
- `tests/int/kits.int.spec.ts`: {receiveResult}
- `tests/int/lab-files-read.int.spec.ts`: {receiveResult}
- `tests/int/lab-plate-uploads.int.spec.ts`: {keepPlateFile, labUploadsFor, linkHeld, receiveSample, rejectHeld, uploadsForStaff, type SampleUpload}
- `tests/int/organizations.int.spec.ts`: {receiveResult}

## `src/lib/kits/orderLabels.ts`

- `src/app/(frontend)/kits/actions.ts`: {makeOrderLabels}
- `src/app/(frontend)/kits/packing/page.tsx`: {boxUsage}
- `src/app/(frontend)/kits/page.tsx`: {ordersWithLabelProblems}
- `src/app/(frontend)/kits/problems/page.tsx`: {ordersWithLabelProblems}
- `src/lib/kits/checkout.ts`: scheduleOrderLabels (dynamic import)
- `src/lib/kits/kits.ts`: scheduleOrderLabels (dynamic import)
- `src/lib/kits/orderHelp.ts`: {refundOutboundLabels}
- `src/lib/kits/shippingProvider.ts`: {shipFrom}
- `tests/int/kit-event-returns.int.spec.ts`: {makeOrderLabels}
- `tests/int/kit-order-labels.int.spec.ts`: {boxUsage, makeOrderLabels, ordersWithLabelProblems, refundOutboundLabels}

## `src/lib/kits/packing.ts`

- `src/app/(frontend)/kits/batches/[id]/page.tsx`: {planBoxes}
- `src/app/(frontend)/kits/packing/[id]/page.tsx`: {planBoxes}
- `src/lib/kits/lab.ts`: {planBoxes, type PackingPlan}
- `src/lib/kits/returns.ts`: {planBoxes}
- `src/lib/kits/shipmentPlan.ts`: {planBoxes, type BoxOption, type PackingPlan}
- `tests/int/kits.int.spec.ts`: {planBoxes}

## `src/lib/kits/plateFiles.ts`

- `src/app/(frontend)/api/lab/results/route.ts`: {MAX_LAB_FILE_BYTES}
- `src/app/(frontend)/lab/ResultUploader.tsx`: {baseName, headerLine, MAX_LAB_FILE_BYTES, parseQcCsv, PICKER_ACCEPT, qcRowFor, sortDelivery, type PlateFile, type QcRow, type WellGroup}
- `src/lib/kits/labUploads.ts`: {baseName, headerLine, isTrace, MAX_LAB_FILE_BYTES, parseQcCsv, parseWellName, qcRowFor, type QcRow}
- `src/lib/kits/results.ts`: {MAX_LAB_FILE_BYTES as MAX_RESULT_BYTES}
- `src/lib/kits/results.ts`: {codeIn, codeInName, qcSaysNoRead}
- `src/lib/kits/results.ts`: {headerLine as fastaHeader}
- `tests/int/lab-plate-uploads.int.spec.ts`: {codeInName, parseQcCsv, parseWellName, plateOf, qcRowFor, qcSaysNoRead, sortDelivery}

## `src/lib/kits/release.ts`

- `src/lib/biosecurity/labEntry.ts`: {releasePathogenResult}
- `src/plugins/onePhylogenySite.ts`: (dynamic import)
- `tests/int/lab-release.int.spec.ts`: releaseForApprovedResult (dynamic import)

## `src/lib/kits/resolveSiteScan.ts`

- `src/app/(frontend)/k/[code]/page.tsx`: {resolveSiteScan}
- `src/plugins/scanSite.ts`: {scanRefused}
- `tests/int/masquerade-gates.int.spec.ts`: {resolveSiteScan}
- `tests/int/scan-links.int.spec.ts`: {resolveSiteScan}

## `src/lib/kits/results.ts`

- `src/app/(frontend)/lab/actions.ts`: {matchResults, type ResultMatch}
- `src/lib/kits/labUploads.ts`: {fastaProblem, labKits, labOf, matchOne, registerSequence, registerTrace, sha256Hex, type LabKits, type ResultKit, type ResultMatch}
- `tests/int/kits.int.spec.ts`: {fastaProblem, matchResults, registerSequence, sha256Hex}
- `tests/int/lab-plate-uploads.int.spec.ts`: {matchResults, sha256Hex}
- `tests/int/lab-release.int.spec.ts`: registerSequence (dynamic import)
- `tests/int/organizations.int.spec.ts`: {matchResults}

## `src/lib/kits/returns.ts`

- `src/app/(frontend)/kits/actions.ts`: {makeOrderReturnLabels, reprintReturnLabel}
- `src/app/(frontend)/kits/problems/page.tsx`: {staleReturnLabels}
- `src/app/(frontend)/settings/tests/actions.ts`: {customerReturnLabel}
- `src/collections/Kits/index.ts`: (dynamic import)
- `src/endpoints/easypostWebhook.ts`: {applyRefundEvent}
- `src/endpoints/returnLabels.ts`: {cancelReturnLabels, refundState}
- `src/lib/kits/orderHelp.ts`: {cancelUnneededReturnLabels, refundState}
- `src/lib/kits/orderLabels.ts`: {buy, customerAddress, hubLabel, returnHub}
- `src/lib/kits/seed.ts`: {makeOrderReturnLabels, reprintReturnLabel, staleReturnLabels}
- `src/lib/kits/shippingProvider.ts`: {returnHub}
- `tests/int/kit-event-returns.int.spec.ts`: {customerReturnLabel}
- `tests/int/kit-order-labels.int.spec.ts`: {applyRefundEvent}
- `tests/int/kits.int.spec.ts`: {applyRefundEvent, cancelReturnLabels, customerReturnLabel, makeOrderReturnLabels, refundState, reprintReturnLabel, returnLabelSpend, staleReturnLabels}

## `src/lib/kits/scanKind.ts`

- `src/plugins/scanSite.ts`: {kitScanKind}

## `src/lib/kits/shipmentPlan.ts`

- `src/lib/kits/orderLabels.ts`: {type BoxTypeDoc, planShipment, type Pricer, type ShipmentPlan}
- `src/lib/kits/rateStudy.ts`: {type BoxTypeDoc, outside, planShipment, type Pricer, type ShipmentPlan}
- `tests/int/kits-shipping.int.spec.ts`: {type BoxTypeDoc, candidates, planShipment, type Pricer}

## `src/lib/kits/shippingProvider.ts`

- `src/plugins/kittingSite.ts`: {kitsShippingProvider}
- `tests/int/kit-order-labels.int.spec.ts`: {kitsShippingProvider}

## `src/lib/kits/status.ts`

- `src/app/(frontend)/kits/problems/page.tsx`: {KitStatus} (type)
- `src/app/(frontend)/settings/tests/KitProgress.tsx`: {PROGRESS_STEPS, progressOf, type KitStatus, type ProgressStep}
- `src/app/(frontend)/settings/tests/kits/[code]/page.tsx`: {KitStatus} (type)
- `src/app/(frontend)/settings/tests/page.tsx`: {orderSummary, progressOf, type KitStatus}
- `src/collections/Kits/index.ts`: {KIT_EVENT_LABELS, KIT_EVENT_TYPES, KIT_STATUS_LABELS, KIT_STATUSES}
- `src/lib/kits/kits.ts`: {ACTIVATABLE, type KitEventType, type KitStatus, PACKABLE, statusAfter}
- `src/lib/kits/lab.ts`: {CHECKABLE_IN}
- `src/lib/kits/labUploads.ts`: {RESULTABLE}
- `src/lib/kits/problems.ts`: {KitStatus} (type)
- `src/lib/kits/release.ts`: {KitStatus} (type)
- `src/lib/kits/results.ts`: {RESULTABLE}
- `src/lib/kits/timeline.ts`: {PROGRESS_STEPS, progressOf, type KitStatus, type ProgressStep}
- `tests/int/kit-timeline.int.spec.ts`: {PROGRESS_STEPS, KIT_STATUSES, type KitStatus}
- `tests/int/kits.int.spec.ts`: {orderSummary, PROGRESS_STEPS, progressOf, statusAfter}
- `tests/int/lab-release.int.spec.ts`: {PROGRESS_STEPS, progressOf, type KitStatus}

## `src/lib/kits/tracking.ts`

- `src/endpoints/easypostWebhook.ts`: {applyTrackerEvent}
- `src/lib/kits/seed.ts`: {applyTrackerEvent}
- `tests/int/kits.int.spec.ts`: {applyTrackerEvent}

## `src/lib/shipping/address.ts`

- `src/collections/Kits/index.ts`: {addressProblems, type AddressProblem}
- `src/lib/kits/orderLabels.ts`: {AddressError, labelAddress, type LabelAddress, type StoredAddress}
- `src/lib/kits/rateStudy.ts`: {LabelAddress} (type)
- `src/lib/kits/rateStudy.ts`: {StoredAddress} (type)
- `src/lib/kits/returns.ts`: {addressKey, AddressError, labelAddress, type LabelAddress, type StoredAddress}
- `src/lib/kits/shippingProvider.ts`: {LabelAddress} (type)
- `src/lib/shipping/easypost.ts`: {AddressError, labelAddress, type LabelAddress, type StoredAddress}
- `tests/int/easypost.int.spec.ts`: {labelAddress}
- `tests/int/kits-shipping.int.spec.ts`: {labelAddress}
- `tests/int/kits.int.spec.ts`: {addressProblems, carriersFor, labelAddress}

## `src/lib/shipping/easypost.ts`

- `src/endpoints/returnLabels.ts`: {USPS_REFUND_DAYS}
- `src/lib/kits/orderLabels.ts`: {buyQuote, EasyPostError, easypostMode, quoteReturn, quoteShipment, refundLabel, USPS_REFUND_DAYS}
- `src/lib/kits/rateStudy.ts`: {quoteReturn, quoteShipment, type EasyPostMode}
- `src/lib/kits/returns.ts`: {buyReturnLabel, EasyPostError, type Parcel, refundLabel, USPS_REFUND_DAYS}
- `src/lib/kits/shippingProvider.ts`: {EasyPostError, easypostMode, quoteReturn, quoteShipment}
- `tests/int/easypost.int.spec.ts`: {buyLabel, buyReturnLabel, EasyPostError, easypostMode, pickRate, verifyAddress}
- `tests/int/kits-shipping.int.spec.ts`: {buyQuote, quoteReturn, quoteShipment}

## `src/lib/shipping/fakeEasyPost.ts`

- `tests/int/kit-event-returns.int.spec.ts`: {fakeEasyPost}
- `tests/int/kit-order-labels.int.spec.ts`: {fakeEasyPost}
- `tests/int/kits-shipping.int.spec.ts`: {fakeEasyPost, fakePrices, fakeZone}

## `src/lib/shipping/notices.ts`

- `src/lib/kits/codes.ts`: {trackingLink}
- `src/lib/kits/kits.ts`: {type NoticeDelivery, sendShipmentNotice, type ShipmentNotice, shipmentEmail}
- `src/lib/kits/tracking.ts`: {sendShipmentNotice, type ShipmentLeg}
- `src/lib/shipping/trackerWebhook.ts`: {ShipmentEvent} (type)
- `tests/int/kits.int.spec.ts`: {SHIPMENT_EVENTS, shipmentEmail}

## `src/lib/shipping/trackerWebhook.ts`

- `src/endpoints/easypostWebhook.ts`: {parseRefundEvent, parseTrackerEvent, verifyEasyPostSignature}
- `src/lib/kits/tracking.ts`: {noticeFor, tooOld, type TrackerEvent}
- `tests/int/kits.int.spec.ts`: {parseRefundEvent, verifyEasyPostSignature}
