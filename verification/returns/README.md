# One repacked parcel, exact purchased-line and label identity

The existing return portal intentionally uses purchased line identity, not
original outbound box identity, for repacking. Two independent purchases
with the same SKU must not collapse into one line; one new parcel has its
own immutable label request and recovery identity. A lost carrier reply
may have already purchased a label. A warehouse receipt retry must not add
the same units twice.

The bounded `ReturnParcelIdentity` model has two distinct purchased lines
of the same SKU, one parcel/authorization and one immutable receipt. It
requires exact selected line quantities, at most one purchased label and
at most one applied receipt. TLC explored 6 generated / 5 distinct states;
deliberate SKU collapse, rebuy after an unknown reply and repeated receipt
each violate their named invariant (exit 12). It abstracts away actual
carrier/Shopify acceptance, fees, inventory recognition and refund.

The PostgreSQL fixture in customer-return-complex-flow.test exercises the
existing return submission, actual DB authorization and manifest,
fake provider lost-response/recovery, and actual parcel receiving owner:
a purchased sleeve line spans three original Shopify fulfillments, and a
second purchased line has the same SKU. One repacked parcel contains six
units of the first and one of the second. One RMA and label attempt are
stored; the provider purchases once, exact receipt retries return seven
received units, and no inventory or refund mutation occurs at label or
parcel receipt. Later inspection/disposition and real carrier acceptance
remain distinct concerns.
