// Real Firestore rules validation against the emulator.
//
// This is the check that tests/security-rules.js cannot do. That file is a
// hand-written paraphrase of firestore.rules, so it can only ever confirm that
// the paraphrase matches itself. It already missed one real bug: it modelled
// the request status vocabulary as 'picked_up' while the client writes
// 'borrowed', and both the mock and the test agreed with each other.
//
// Run with:  node tests/run-emulator.js tests/firestore-rules.test.js
//
// Requires a running Firestore emulator (see run-emulator.js) and
// FIRESTORE_EMULATOR_HOST.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    initializeTestEnvironment,
    assertFails,
    assertSucceeds
} from '@firebase/rules-unit-testing';
import firebase from 'firebase/compat/app';
import 'firebase/compat/firestore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, '..');
const rules = fs.readFileSync(path.join(repoRoot, 'firestore.rules'), 'utf8');

const HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const [emHost, emPort] = HOST.split(':');
const projectId = process.env.GCLOUD_PROJECT || 'demo-rules';

const testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
        rules,
        host: emHost,
        port: Number(emPort)
    }
});

// Settings are per-context in @firebase/rules-unit-testing v5, not on the
// environment. experimentalForceLongPolling:false keeps a denied write from
// holding an open stream: without it the client retries with backoff and the
// promise can outlive any sensible test timeout.
const CLIENT_SETTINGS = { experimentalForceLongPolling: false };

let passed = 0;
let failed = 0;

async function test(name, fn) {
    await testEnv.clearFirestore();
    try {
        await fn();
        console.log(`[PASS] ${name}`);
        passed++;
    } catch (err) {
        console.error(`[FAIL] ${name}`);
        console.error('   ', err.message?.split('\n').slice(0, 6).join('\n    '));
        failed++;
    }
}

const dbFor = uid => testEnv.authenticatedContext(uid).firestore(CLIENT_SETTINGS);

// Seed helper that bypasses rules, like a trusted server would.
const seed = data => testEnv.withSecurityRulesDisabled(async ctx => data(ctx.firestore()));

const ALICE = 'alice-uid';
const BOB = 'bob-uid';
const CAROL = 'carol-uid';

await test('rules file compiles (all suites below depend on it)', async () => {
    // A compile error makes every assertion fail with a rules error rather
    // than a permission error, so assert a permitted write works.
    await assertSucceeds(dbFor(ALICE).collection('profiles').doc(ALICE).set({
        full_name: 'Alice'
    }));
});

// ---------------------------------------------------------------- profiles
await test('profiles: owner may write own profile', async () => {
    await assertSucceeds(dbFor(ALICE).collection('profiles').doc(ALICE).set({
        full_name: 'Alice', bio: 'hello'
    }));
});

await test('profiles: may not write another profile', async () => {
    await seed(async db => db.collection('profiles').doc(BOB).set({ full_name: 'Bob' }));
    await assertFails(dbFor(ALICE).collection('profiles').doc(BOB).set({ full_name: 'hijack' }));
});

await test('profiles: reputation_score is server-owned', async () => {
    await assertFails(dbFor(ALICE).collection('profiles').doc(ALICE)
        .set({ full_name: 'Alice', reputation_score: 1 }));
});

await test('profiles: carbon_saved_kg is server-owned (VULN-14)', async () => {
    await seed(async db => db.collection('profiles').doc(ALICE).set({
        full_name: 'Alice', carbon_saved_kg: 10
    }));
    // The original bug: crediting the counterparty's carbon here is denied,
    // which is why confirmReturn failed in production.
    await assertFails(dbFor(BOB).collection('profiles').doc(ALICE)
        .update({ carbon_saved_kg: 12 }));
    await assertFails(dbFor(ALICE).collection('profiles').doc(ALICE)
        .update({ carbon_saved_kg: 12 }));
});

// -------------------------------------------------------------------- items
await test('items: owner may create', async () => {
    await assertSucceeds(dbFor(ALICE).collection('items').doc('item1').set({
        name: 'Book', owner_id: ALICE, is_available: true, status: 'available',
        created_at: new Date()
    }));
});

await test('items: may not create with another owner_id', async () => {
    await assertFails(dbFor(BOB).collection('items').doc('item1').set({
        name: 'Book', owner_id: ALICE
    }));
});

await test('items: a book copy requires a canonical book and owner', async () => {
    // No book_id: a physical copy cannot exist without its canonical book.
    await assertFails(dbFor(ALICE).collection('items').doc('copy1').set({
        name: 'The Great Gatsby', owner_id: ALICE, kind: 'book'
    }));
    // A book copy with owner + book_id succeeds.
    await assertSucceeds(dbFor(ALICE).collection('items').doc('copy1').set({
        name: 'The Great Gatsby', owner_id: ALICE, kind: 'book', book_id: 'book1'
    }));
    // A book copy cannot be created for another owner either.
    await assertFails(dbFor(BOB).collection('items').doc('copy2').set({
        name: 'The Great Gatsby', owner_id: ALICE, kind: 'book', book_id: 'book1'
    }));
});

await test('items: v1 listing types only (no new rentals)', async () => {
    await assertFails(dbFor(ALICE).collection('items').doc('item1').set({
        name: 'Book', owner_id: ALICE, listing_type: 'rental'
    }));
    await assertFails(dbFor(ALICE).collection('items').doc('item1').set({
        name: 'Book', owner_id: ALICE, listing_type: 'free'
    }));
    await assertSucceeds(dbFor(ALICE).collection('items').doc('item1').set({
        name: 'Book', owner_id: ALICE, listing_type: 'borrow'
    }));
    await assertSucceeds(dbFor(ALICE).collection('items').doc('item2').set({
        name: 'Book', owner_id: ALICE, listing_type: 'giveaway'
    }));
    await assertSucceeds(dbFor(ALICE).collection('items').doc('item3').set({
        name: 'Book', owner_id: ALICE, listing_type: 'swap'
    }));
});

await test('items: legacy rental rows stay editable without becoming new rentals', async () => {
    await seed(async db => db.collection('items').doc('legacy').set({
        name: 'Legacy rental book', owner_id: ALICE, listing_type: 'rental',
        condition: 'fair'
    }));
    // Editing other copy fields is allowed; the legacy type is preserved.
    await assertSucceeds(dbFor(ALICE).collection('items').doc('legacy')
        .update({ condition: 'good' }));
    // But an edit that changes the listing type to a retired value is denied.
    await assertFails(dbFor(ALICE).collection('items').doc('legacy')
        .update({ listing_type: 'free' }));
    await seed(async db => db.collection('items').doc('modern').set({
        name: 'Modern book', owner_id: ALICE, listing_type: 'borrow'
    }));
    await assertFails(dbFor(ALICE).collection('items').doc('modern')
        .update({ listing_type: 'rental' }));
});

await test('items: stranger may not update', async () => {
    await seed(async db => db.collection('items').doc('item1').set({
        name: 'Book', owner_id: ALICE, status: 'available', is_available: true
    }));
    await assertFails(dbFor(BOB).collection('items').doc('item1').update({ status: 'borrowed' }));
});

// ------------------------------------------------- borrower lifecycle (VULN-13)
await test('items: borrower in an in-flight request may advance lifecycle', async () => {
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            name: 'Book', owner_id: ALICE, status: 'approved', is_available: true,
            active_request_id: 'req1'
        });
        await db.collection('requests').doc('req1').set({
            item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
            status: 'approved', created_at: new Date()
        });
    });
    // This is markPickedUp. It was denied by the old owner-only rule.
    await assertSucceeds(dbFor(BOB).collection('items').doc('item1')
        .update({ status: 'borrowed', is_available: false }));
});

await test('items: status vocabulary must match the client (borrowed, not picked_up)', async () => {
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            name: 'Book', owner_id: ALICE, status: 'approved', is_available: true,
            active_request_id: 'req1'
        });
        await db.collection('requests').doc('req1').set({
            item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
            status: 'borrowed', created_at: new Date()
        });
    });
    // markReturned: the request is 'borrowed', which must count as in-flight.
    await assertSucceeds(dbFor(BOB).collection('items').doc('item1')
        .update({ status: 'returned', is_available: false }));
});

await test('items: borrower may not rewrite listing fields', async () => {
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            name: 'Book', owner_id: ALICE, status: 'approved', is_available: true,
            active_request_id: 'req1'
        });
        await db.collection('requests').doc('req1').set({
            item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
            status: 'approved', created_at: new Date()
        });
    });
    await assertFails(dbFor(BOB).collection('items').doc('item1').update({ owner_id: BOB }));
    await assertFails(dbFor(BOB).collection('items').doc('item1').update({ name: 'Mine now' }));
    // The participant must not be able to repoint active_request_id either.
    await assertFails(dbFor(BOB).collection('items').doc('item1')
        .update({ active_request_id: 'req_other' }));
});

await test('items: completed request revokes borrower write access', async () => {
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            name: 'Book', owner_id: ALICE, status: 'available', is_available: true
        });
        await db.collection('requests').doc('req1').set({
            item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
            status: 'completed', created_at: new Date()
        });
    });
    // Terminal request: isRequestParticipant must not grant write access.
    await assertFails(dbFor(BOB).collection('items').doc('item1').update({ is_available: false }));
    // Owner keeps full control.
    await assertSucceeds(dbFor(ALICE).collection('items').doc('item1').update({ is_available: false }));
});

await test('items: a non-participant named by active_request_id is still denied', async () => {
    // Guards the regression class that made this suite worth building: the
    // rule must authorise against ONE document, not a query. A third party
    // (CAROL) is named on the item by active_request_id but is neither the
    // borrower nor the lender of that request, so she must be refused.
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            name: 'Book', owner_id: ALICE, status: 'approved', is_available: true,
            active_request_id: 'req1'
        });
        await db.collection('requests').doc('req1').set({
            item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
            status: 'approved', created_at: new Date()
        });
    });
    await assertFails(dbFor(CAROL).collection('items').doc('item1')
        .update({ status: 'borrowed' }));
    // And the request must be for THIS item: a stale id pointing elsewhere
    // grants nothing even to a genuine borrower.
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            name: 'Book', owner_id: ALICE, status: 'approved', is_available: true,
            active_request_id: 'req_other'
        });
        await db.collection('requests').doc('req_other').set({
            item_id: 'item2', borrower_id: BOB, lender_id: ALICE,
            status: 'approved', created_at: new Date()
        });
    });
    await assertFails(dbFor(BOB).collection('items').doc('item1')
        .update({ status: 'borrowed' }));
});

// ----------------------------------------------------------------- requests
await test('requests: create requires lender_id (the original VULN-02 break)', async () => {
    await seed(async db => db.collection('items').doc('item1').set({
        name: 'Book', owner_id: ALICE, status: 'available', is_available: true
    }));
    // createBorrowRequest used to omit lender_id, which firestore.rules rejects.
    await assertFails(dbFor(BOB).collection('requests').doc('req1').set({
        item_id: 'item1', borrower_id: BOB, status: 'pending', created_at: new Date()
    }));
    // With lender_id present it succeeds.
    await assertSucceeds(dbFor(BOB).collection('requests').doc('req1').set({
        item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
        status: 'pending', created_at: new Date()
    }));
});

await test('requests: may not borrow own item', async () => {
    await assertFails(dbFor(ALICE).collection('requests').doc('req1').set({
        item_id: 'item1', borrower_id: ALICE, lender_id: ALICE,
        status: 'pending', created_at: new Date()
    }));
});

await test('requests: identity fields are immutable', async () => {
    await seed(async db => db.collection('requests').doc('req1').set({
        item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
        status: 'pending', created_at: new Date()
    }));
    await assertFails(dbFor(ALICE).collection('requests').doc('req1').update({ borrower_id: CAROL }));
});

await test('requests: deletes are denied (audit trail)', async () => {
    await seed(async db => db.collection('requests').doc('req1').set({
        item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
        status: 'pending', created_at: new Date()
    }));
    await assertFails(dbFor(ALICE).collection('requests').doc('req1').delete());
});

// ------------------------------------------------ items/private (location privacy)
await test('items/private: owner may write and read private location', async () => {
    await seed(async db => db.collection('items').doc('item1').set({
        name: 'Tent', owner_id: ALICE, is_available: true, status: 'available'
    }));
    await assertSucceeds(dbFor(ALICE).collection('items').doc('item1').collection('private').doc('location').set({
        exact_address: '123 Market St, San Francisco, CA',
        pickup_instructions: 'Gate code 4321'
    }));
    await assertSucceeds(dbFor(ALICE).collection('items').doc('item1').collection('private').doc('location').get());
});

await test('items/private: non-owner cannot write private location', async () => {
    await seed(async db => db.collection('items').doc('item1').set({
        name: 'Tent', owner_id: ALICE, is_available: true, status: 'available'
    }));
    await assertFails(dbFor(BOB).collection('items').doc('item1').collection('private').doc('location').set({
        exact_address: 'Hacked address'
    }));
});

await test('items/private: privacy before approval, reveal upon approval, and stranger denied', async () => {
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            name: 'Tent', owner_id: ALICE, is_available: true, status: 'available',
            active_request_id: 'req1'
        });
        await db.collection('items').doc('item1').collection('private').doc('location').set({
            exact_address: '123 Market St',
            pickup_instructions: 'Ring doorbell'
        });
        await db.collection('requests').doc('req1').set({
            item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
            status: 'pending', created_at: new Date()
        });
    });

    // Pending borrower is denied
    await assertFails(dbFor(BOB).collection('items').doc('item1').collection('private').doc('location').get());
    // Stranger is denied
    await assertFails(dbFor(CAROL).collection('items').doc('item1').collection('private').doc('location').get());

    // Once approved, borrower may read
    await seed(async db => {
        await db.collection('items').doc('item1').update({ status: 'approved' });
        await db.collection('requests').doc('req1').update({ status: 'approved' });
    });
    await assertSucceeds(dbFor(BOB).collection('items').doc('item1').collection('private').doc('location').get());
    // Stranger is STILL denied
    await assertFails(dbFor(CAROL).collection('items').doc('item1').collection('private').doc('location').get());
});

await test('items/private: access permitted across active lifecycle, revoked on cancel/decline', async () => {
    for (const status of ['borrowed', 'shipped', 'delivered', 'returned', 'completed']) {
        await seed(async db => {
            await db.collection('items').doc('item1').set({
                name: 'Tent', owner_id: ALICE, is_available: false, status: status,
                active_request_id: 'req1'
            });
            await db.collection('items').doc('item1').collection('private').doc('location').set({
                exact_address: '123 Market St'
            });
            await db.collection('requests').doc('req1').set({
                item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
                status: status, created_at: new Date()
            });
        });
        await assertSucceeds(dbFor(BOB).collection('items').doc('item1').collection('private').doc('location').get());
    }

    // Cancelled / declined revoked
    for (const terminalStatus of ['cancelled', 'declined']) {
        await seed(async db => {
            await db.collection('items').doc('item1').set({
                name: 'Tent', owner_id: ALICE, is_available: true, status: 'available',
                active_request_id: 'req1'
            });
            await db.collection('items').doc('item1').collection('private').doc('location').set({
                exact_address: '123 Market St'
            });
            await db.collection('requests').doc('req1').set({
                item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
                status: terminalStatus, created_at: new Date()
            });
        });
        await assertFails(dbFor(BOB).collection('items').doc('item1').collection('private').doc('location').get());
    }
});

await test('requests: full borrow lifecycle transitions and permissions', async () => {
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            name: 'Lawnmower', owner_id: ALICE, is_available: true, status: 'available'
        });
        await db.collection('requests').doc('req1').set({
            item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
            status: 'pending', created_at: new Date()
        });
    });

    // 1. Borrower cannot approve own request
    await assertFails(dbFor(BOB).collection('requests').doc('req1').update({
        status: 'approved', confirmed_at: new Date()
    }));
    // Stranger cannot approve
    await assertFails(dbFor(CAROL).collection('requests').doc('req1').update({
        status: 'approved', confirmed_at: new Date()
    }));
    // Lender approves
    await assertSucceeds(dbFor(ALICE).collection('requests').doc('req1').update({
        status: 'approved', confirmed_at: new Date()
    }));

    // 2. Borrower marks picked up (borrowed)
    await assertSucceeds(dbFor(BOB).collection('requests').doc('req1').update({
        status: 'borrowed', picked_up_at: new Date()
    }));

    // 3. Borrower marks returned
    await assertSucceeds(dbFor(BOB).collection('requests').doc('req1').update({
        status: 'returned', returned_at: new Date()
    }));

    // 4. Borrower cannot self-complete
    await assertFails(dbFor(BOB).collection('requests').doc('req1').update({
        status: 'completed', completed_at: new Date()
    }));
    // Stranger cannot complete
    await assertFails(dbFor(CAROL).collection('requests').doc('req1').update({
        status: 'completed', completed_at: new Date()
    }));
    // Lender completes
    await assertSucceeds(dbFor(ALICE).collection('requests').doc('req1').update({
        status: 'completed', completed_at: new Date()
    }));
});

await test('requests: shipping fulfillment transitions (shipped -> delivered -> returned -> completed)', async () => {
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            name: 'Camera', owner_id: ALICE, is_available: false, status: 'approved',
            active_request_id: 'req1'
        });
        await db.collection('requests').doc('req1').set({
            item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
            status: 'approved', fulfillment_method: 'shipping', created_at: new Date()
        });
    });

    // Lender ships with carrier & tracking
    await assertSucceeds(dbFor(ALICE).collection('requests').doc('req1').update({
        status: 'shipped', shipped_at: new Date(), carrier: 'UPS', tracking_number: '1Z9999999999999999'
    }));

    // Stranger cannot deliver
    await assertFails(dbFor(CAROL).collection('requests').doc('req1').update({
        status: 'delivered', delivered_at: new Date()
    }));

    // Borrower marks delivered
    await assertSucceeds(dbFor(BOB).collection('requests').doc('req1').update({
        status: 'delivered', delivered_at: new Date()
    }));

    // Borrower marks returned from delivered
    await assertSucceeds(dbFor(BOB).collection('requests').doc('req1').update({
        status: 'returned', returned_at: new Date()
    }));

    // Lender confirms completion
    await assertSucceeds(dbFor(ALICE).collection('requests').doc('req1').update({
        status: 'completed', completed_at: new Date()
    }));
});

await test('requests: giveaway direct completion from approved', async () => {
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            name: 'Desk', owner_id: ALICE, is_available: false, status: 'approved',
            listing_type: 'giveaway', active_request_id: 'req1'
        });
        await db.collection('requests').doc('req1').set({
            item_id: 'item1', borrower_id: BOB, lender_id: ALICE,
            status: 'approved', listing_type: 'giveaway', created_at: new Date()
        });
    });

    // Lender completes giveaway directly from approved
    await assertSucceeds(dbFor(ALICE).collection('requests').doc('req1').update({
        status: 'completed', completed_at: new Date()
    }));
});

await test('requests: two-sided swap dual confirmation and permissions', async () => {
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            name: 'Guitar', owner_id: ALICE, is_available: false, status: 'approved',
            listing_type: 'swap', active_request_id: 'req1'
        });
        await db.collection('items').doc('item2').set({
            name: 'Keyboard', owner_id: BOB, is_available: false, status: 'approved',
            listing_type: 'swap', active_request_id: 'req1'
        });
        await db.collection('requests').doc('req1').set({
            item_id: 'item1', offered_item_id: 'item2', borrower_id: BOB, lender_id: ALICE,
            type: 'swap', status: 'approved', created_at: new Date()
        });
    });

    // Stranger cannot confirm
    await assertFails(dbFor(CAROL).collection('requests').doc('req1').update({
        borrower_confirmed_at: new Date()
    }));

    // Borrower confirms
    await assertSucceeds(dbFor(BOB).collection('requests').doc('req1').update({
        borrower_confirmed_at: new Date()
    }));

    // Lender confirms & completes
    await assertSucceeds(dbFor(ALICE).collection('requests').doc('req1').update({
        lender_confirmed_at: new Date(),
        status: 'completed',
        completed_at: new Date()
    }));
});

// ---------------------------------------------------- transaction_events
await test('transaction_events: participant may append event', async () => {
    await assertSucceeds(dbFor(ALICE).collection('transaction_events').doc('evt1').set({
        request_id: 'req1', item_id: 'item1', actor_id: ALICE, event_type: 'approved',
        created_at: new Date()
    }));
});

await test('transaction_events: stranger may not append with someone elses actor_id', async () => {
    await assertFails(dbFor(CAROL).collection('transaction_events').doc('evt2').set({
        request_id: 'req1', item_id: 'item1', actor_id: ALICE, event_type: 'approved',
        created_at: new Date()
    }));
});

await test('transaction_events: ledger is immutable (no update or delete)', async () => {
    await seed(async db => db.collection('transaction_events').doc('evt1').set({
        request_id: 'req1', item_id: 'item1', actor_id: ALICE, event_type: 'approved', created_at: new Date()
    }));
    await assertFails(dbFor(ALICE).collection('transaction_events').doc('evt1').update({
        event_type: 'tampered'
    }));
    await assertFails(dbFor(ALICE).collection('transaction_events').doc('evt1').delete());
});

// ----------------------------------------------------------- impact_events
await test('impact_events: actor may append their own credit', async () => {
    await assertSucceeds(dbFor(ALICE).collection('impact_events').doc('e1').set({
        actor_id: ALICE, beneficiary_id: BOB, kind: 'loan', credit_kg: 2,
        request_id: 'req1', created_at: new Date()
    }));
});

await test('impact_events: actor_id must be the authenticated user', async () => {
    await assertFails(dbFor(ALICE).collection('impact_events').doc('e1').set({
        actor_id: CAROL, beneficiary_id: BOB, kind: 'loan', credit_kg: 2
    }));
});

await test('impact_events: ledger is immutable (no update, no delete)', async () => {
    await seed(async db => db.collection('impact_events').doc('e1').set({
        actor_id: ALICE, beneficiary_id: BOB, kind: 'loan', credit_kg: 2
    }));
    await assertFails(dbFor(ALICE).collection('impact_events').doc('e1').update({ credit_kg: 999 }));
    await assertFails(dbFor(ALICE).collection('impact_events').doc('e1').delete());
});

await test('impact_events: reversal requires kind and reverses_event_id', async () => {
    await assertSucceeds(dbFor(ALICE).collection('impact_events').doc('e2').set({
        actor_id: ALICE, beneficiary_id: BOB, kind: 'reversal',
        credit_kg: -2, reverses_event_id: 'e1'
    }));
    // A bare negative credit is not a valid reversal.
    await assertFails(dbFor(ALICE).collection('impact_events').doc('e3').set({
        actor_id: ALICE, beneficiary_id: BOB, kind: 'loan', credit_kg: -2
    }));
});

await test('impact_events: credit magnitude is bounded', async () => {
    await assertFails(dbFor(ALICE).collection('impact_events').doc('e4').set({
        actor_id: ALICE, beneficiary_id: BOB, kind: 'loan', credit_kg: 5000
    }));
});

// ------------------------------------------------------------------ ratings
await test('ratings: rater_id must be the authenticated user', async () => {
    // request_id is a required field: without it the create is rejected for a
    // different (correct) reason, which would mask an rater_id check regression.
    await assertFails(dbFor(ALICE).collection('ratings').doc('r1').set({
        ratee_id: BOB, rater_id: CAROL, score: 5, request_id: 'req1'
    }));
    await assertSucceeds(dbFor(ALICE).collection('ratings').doc('r1').set({
        ratee_id: BOB, rater_id: ALICE, score: 5, request_id: 'req1'
    }));
});

// -------------------------------------------------------- transaction_events
await test('transaction_events: actor may append own event', async () => {
    await assertSucceeds(dbFor(ALICE).collection('transaction_events').doc('ev1').set({
        actor_id: ALICE,
        request_id: 'req1',
        item_id: 'item1',
        event_type: 'requested'
    }));
});

await test('transaction_events: actor_id must match authenticated user', async () => {
    await assertFails(dbFor(ALICE).collection('transaction_events').doc('ev2').set({
        actor_id: BOB,
        request_id: 'req1',
        item_id: 'item1',
        event_type: 'requested'
    }));
});

await test('transaction_events: immutable (no update, no delete)', async () => {
    await seed(async db => db.collection('transaction_events').doc('ev3').set({
        actor_id: ALICE, request_id: 'req1', item_id: 'item1', event_type: 'requested'
    }));
    await assertFails(dbFor(ALICE).collection('transaction_events').doc('ev3').update({ event_type: 'tampered' }));
    await assertFails(dbFor(ALICE).collection('transaction_events').doc('ev3').delete());
});

// ---------------------------------------------------- private item location
await test('private location: owner may write and read exact address', async () => {
    await seed(async db => db.collection('items').doc('item1').set({
        owner_id: ALICE, name: 'Book', location_area: 'Springfield'
    }));
    await assertSucceeds(dbFor(ALICE).collection('items').doc('item1')
        .collection('private').doc('location').set({
            exact_address: '123 Main St, Springfield'
        }));
    await assertSucceeds(dbFor(ALICE).collection('items').doc('item1')
        .collection('private').doc('location').get());
});

await test('private location: stranger cannot read exact address', async () => {
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            owner_id: ALICE, name: 'Book', location_area: 'Springfield'
        });
        await db.collection('items').doc('item1').collection('private').doc('location').set({
            exact_address: '123 Main St, Springfield'
        });
    });
    await assertFails(dbFor(CAROL).collection('items').doc('item1')
        .collection('private').doc('location').get());
});

await test('private location: borrower cannot read before approval, but can read after approval', async () => {
    await seed(async db => {
        await db.collection('items').doc('item1').set({
            owner_id: ALICE, name: 'Book', location_area: 'Springfield',
            active_request_id: 'req1'
        });
        await db.collection('items').doc('item1').collection('private').doc('location').set({
            exact_address: '123 Main St, Springfield'
        });
        // Initially request is pending
        await db.collection('requests').doc('req1').set({
            item_id: 'item1', lender_id: ALICE, borrower_id: BOB, status: 'pending'
        });
    });

    // Bob cannot read while pending
    await assertFails(dbFor(BOB).collection('items').doc('item1')
        .collection('private').doc('location').get());

    // Once approved:
    await seed(async db => {
        await db.collection('requests').doc('req1').update({ status: 'approved' });
    });

    // Bob CAN read exact address once approved!
    await assertSucceeds(dbFor(BOB).collection('items').doc('item1')
        .collection('private').doc('location').get());
});

// ---------------------------------------------------------------- books
const serverTimestamp = () => firebase.firestore.FieldValue.serverTimestamp();

const validBook = () => ({
    created_by: ALICE,
    title: 'The Great Gatsby',
    title_normalized: 'great gatsby',
    authors: ['F. Scott Fitzgerald'],
    isbns: ['9780743273565'],
    copies_count: 1,
    available_copies_count: 1,
    created_at: serverTimestamp(),
    updated_at: serverTimestamp()
});

await test('books: public read (authenticated & unauthenticated)', async () => {
    await seed(async db => {
        await db.collection('books').doc('book1').set({
            created_by: ALICE,
            title: 'The Great Gatsby',
            title_normalized: 'great gatsby',
            authors: ['F. Scott Fitzgerald'],
            isbns: ['9780743273565'],
            copies_count: 1,
            available_copies_count: 1,
            created_at: new Date(),
            updated_at: new Date()
        });
    });
    const anon = testEnv.unauthenticatedContext().firestore(CLIENT_SETTINGS);
    await assertSucceeds(anon.collection('books').doc('book1').get());
    await assertSucceeds(dbFor(ALICE).collection('books').doc('book1').get());
    await assertSucceeds(dbFor(BOB).collection('books').doc('book1').get());
});

await test('books: authenticated create with valid fields succeeds', async () => {
    await assertSucceeds(dbFor(ALICE).collection('books').doc('book1').set(validBook()));
});

await test('books: create fails if unauthenticated or created_by mismatch', async () => {
    const anon = testEnv.unauthenticatedContext().firestore(CLIENT_SETTINGS);
    await assertFails(anon.collection('books').doc('b1').set(validBook()));
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        created_by: BOB
    }));
});

await test('books: create fails with invalid title or title_normalized', async () => {
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        title: ''
    }));
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        title: 'a'.repeat(501)
    }));
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        title_normalized: ''
    }));
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        title_normalized: 'a'.repeat(501)
    }));
});

await test('books: create fails if authors or isbns not list', async () => {
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        authors: 'F. Scott Fitzgerald'
    }));
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        isbns: '9780743273565'
    }));
});

await test('books: create fails if copies_count or available_copies_count invalid', async () => {
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        copies_count: -1
    }));
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        copies_count: 1.5
    }));
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        available_copies_count: -1
    }));
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        available_copies_count: 1.5
    }));
});

await test('books: create fails if created_at or updated_at not request.time', async () => {
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        created_at: new Date('2020-01-01')
    }));
    await assertFails(dbFor(ALICE).collection('books').doc('b1').set({
        ...validBook(),
        updated_at: new Date('2020-01-01')
    }));
});

await test('books: update preserves immutable created_at and created_by', async () => {
    await seed(async db => {
        await db.collection('books').doc('b1').set({
            created_by: ALICE,
            title: 'Original Title',
            title_normalized: 'original title',
            authors: ['Author'],
            isbns: ['1234567890'],
            copies_count: 1,
            available_copies_count: 1,
            created_at: new Date('2026-01-01'),
            updated_at: new Date('2026-01-01')
        });
    });
    // Cannot change created_by
    await assertFails(dbFor(ALICE).collection('books').doc('b1').update({
        created_by: BOB,
        updated_at: serverTimestamp()
    }));
    // Cannot change created_at
    await assertFails(dbFor(ALICE).collection('books').doc('b1').update({
        created_at: serverTimestamp(),
        updated_at: serverTimestamp()
    }));
});

await test('books: authenticated user may update copies_count and available_copies_count', async () => {
    await seed(async db => {
        await db.collection('books').doc('b1').set({
            created_by: ALICE,
            title: 'Original Title',
            title_normalized: 'original title',
            authors: ['Author'],
            isbns: ['1234567890'],
            copies_count: 1,
            available_copies_count: 1,
            created_at: new Date('2026-01-01'),
            updated_at: new Date('2026-01-01')
        });
    });
    // Another user (e.g. BOB) updates inventory copies
    await assertSucceeds(dbFor(BOB).collection('books').doc('b1').update({
        copies_count: 2,
        available_copies_count: 2,
        updated_at: serverTimestamp()
    }));
    // But cannot set negative copies_count
    await assertFails(dbFor(BOB).collection('books').doc('b1').update({
        copies_count: -1,
        updated_at: serverTimestamp()
    }));
    // Or invalid title
    await assertFails(dbFor(BOB).collection('books').doc('b1').update({
        title: '',
        updated_at: serverTimestamp()
    }));
});

await test('books: update requires updated_at to match request.time', async () => {
    await seed(async db => {
        await db.collection('books').doc('b1').set({
            created_by: ALICE,
            title: 'Original Title',
            title_normalized: 'original title',
            authors: ['Author'],
            isbns: ['1234567890'],
            copies_count: 1,
            available_copies_count: 1,
            created_at: new Date('2026-01-01'),
            updated_at: new Date('2026-01-01')
        });
    });
    // Missing updated_at
    await assertFails(dbFor(ALICE).collection('books').doc('b1').update({
        copies_count: 5
    }));
    // Stale updated_at
    await assertFails(dbFor(ALICE).collection('books').doc('b1').update({
        copies_count: 5,
        updated_at: new Date('2020-01-01')
    }));
});

await test('books: delete is disallowed', async () => {
    await seed(async db => {
        await db.collection('books').doc('b1').set({
            created_by: ALICE,
            title: 'Original Title',
            title_normalized: 'original title',
            authors: ['Author'],
            isbns: ['1234567890'],
            copies_count: 1,
            available_copies_count: 1,
            created_at: new Date(),
            updated_at: new Date()
        });
    });
    const anon = testEnv.unauthenticatedContext().firestore(CLIENT_SETTINGS);
    await assertFails(anon.collection('books').doc('b1').delete());
    await assertFails(dbFor(ALICE).collection('books').doc('b1').delete());
    await assertFails(dbFor(BOB).collection('books').doc('b1').delete());
});

// ---------------------------------------------------------------- products
const validProduct = () => ({
    created_by: ALICE,
    name: 'Canned Tomatoes',
    name_normalized: 'canned tomatoes',
    brand: 'Acme',
    gtin: '036000291452',
    gtin_14: '00036000291452',
    gtins: ['036000291452', '00036000291452'],
    listings_count: 0,
    created_at: serverTimestamp(),
    updated_at: serverTimestamp()
});

await test('products: public read (authenticated & unauthenticated)', async () => {
    await seed(async db => {
        await db.collection('products').doc('gtin_00036000291452').set({
            ...validProduct(),
            created_at: new Date(),
            updated_at: new Date()
        });
    });
    const anon = testEnv.unauthenticatedContext().firestore(CLIENT_SETTINGS);
    await assertSucceeds(anon.collection('products').doc('gtin_00036000291452').get());
    await assertSucceeds(dbFor(ALICE).collection('products').doc('gtin_00036000291452').get());
    await assertSucceeds(dbFor(BOB).collection('products').doc('gtin_00036000291452').get());
});

await test('products: authenticated create with valid fields succeeds', async () => {
    await assertSucceeds(dbFor(ALICE).collection('products').doc('gtin_00036000291452').set(validProduct()));
});

await test('products: create fails if unauthenticated, created_by mismatch, or invalid fields', async () => {
    const anon = testEnv.unauthenticatedContext().firestore(CLIENT_SETTINGS);
    await assertFails(anon.collection('products').doc('p1').set(validProduct()));
    await assertFails(dbFor(ALICE).collection('products').doc('p1').set({
        ...validProduct(),
        created_by: BOB
    }));
    await assertFails(dbFor(ALICE).collection('products').doc('p1').set({
        ...validProduct(),
        name: ''
    }));
    await assertFails(dbFor(ALICE).collection('products').doc('p1').set({
        ...validProduct(),
        gtins: '036000291452'
    }));
    await assertFails(dbFor(ALICE).collection('products').doc('p1').set({
        ...validProduct(),
        listings_count: -1
    }));
    await assertFails(dbFor(ALICE).collection('products').doc('p1').set({
        ...validProduct(),
        created_at: new Date('2020-01-01')
    }));
});

await test('products: creator may update metadata; others and deletes may not', async () => {
    await seed(async db => {
        await db.collection('products').doc('p1').set({
            ...validProduct(),
            created_at: new Date('2026-01-01'),
            updated_at: new Date('2026-01-01')
        });
    });
    await assertSucceeds(dbFor(ALICE).collection('products').doc('p1').update({
        description: 'Roma tomatoes, 400 g',
        updated_at: serverTimestamp()
    }));
    await assertFails(dbFor(BOB).collection('products').doc('p1').update({
        description: 'Bob was here',
        updated_at: serverTimestamp()
    }));
    await assertFails(dbFor(ALICE).collection('products').doc('p1').update({
        created_by: BOB,
        updated_at: serverTimestamp()
    }));
    await assertFails(dbFor(ALICE).collection('products').doc('p1').delete());
});

await test('items: barcode/gtin/product fields validate on create', async () => {
    const baseItem = () => ({
        owner_id: ALICE,
        name: 'Canned Tomatoes',
        kind: 'item',
        listing_type: 'borrow'
    });
    await assertSucceeds(dbFor(ALICE).collection('items').doc('i1').set({
        ...baseItem(),
        barcode: '036000291452',
        gtin: '036000291452',
        gtin14: '00036000291452',
        product_id: 'gtin_00036000291452',
        brand: 'Acme'
    }));
    await assertSucceeds(dbFor(ALICE).collection('items').doc('i2').set({
        ...baseItem(),
        barcode: null,
        gtin14: null,
        product_id: null
    }));
    await assertFails(dbFor(ALICE).collection('items').doc('i3').set({
        ...baseItem(),
        barcode: 36000291452
    }));
    await assertFails(dbFor(ALICE).collection('items').doc('i4').set({
        ...baseItem(),
        gtin14: '000360002914520000000'
    }));
    await assertFails(dbFor(ALICE).collection('items').doc('i5').set({
        ...baseItem(),
        product_id: 42
    }));
});

// ----------------------------------------------------------- unauthenticated
await test('all writes require authentication', async () => {
    const anon = testEnv.unauthenticatedContext().firestore(CLIENT_SETTINGS);
    await assertFails(anon.collection('items').doc('i').set({ name: 'x', owner_id: ALICE }));
    await assertFails(anon.collection('profiles').doc(ALICE).set({ full_name: 'x' }));
    await assertFails(anon.collection('requests').doc('r').set({ borrower_id: ALICE }));
    await assertFails(anon.collection('impact_events').doc('e').set({
        actor_id: ALICE, beneficiary_id: BOB, kind: 'loan', credit_kg: 1
    }));
    await assertFails(anon.collection('books').doc('b').set({ title: 'x' }));
});

// ----------------------------------------------------------- visibility & request policy (Issue #18)
await test('items: visibility and request policy schema validation', async () => {
    // Valid values succeed
    await assertSucceeds(dbFor(ALICE).collection('items').doc('item_valid').set({
        name: 'Valid Item',
        owner_id: ALICE,
        visibility: 'trusted',
        request_policy: 'trusted_only',
        trusted_user_ids: [BOB]
    }));

    // Invalid visibility fails
    await assertFails(dbFor(ALICE).collection('items').doc('item_bad_vis').set({
        name: 'Bad Vis',
        owner_id: ALICE,
        visibility: 'secret'
    }));

    // Invalid request policy fails
    await assertFails(dbFor(ALICE).collection('items').doc('item_bad_pol').set({
        name: 'Bad Policy',
        owner_id: ALICE,
        request_policy: 'nobody'
    }));
});

await test('items: read scoping by visibility', async () => {
    await seed(async db => {
        await db.collection('circles').doc('circle1').set({ created_by: ALICE });
        await db.collection('circle_members').doc('circle1_' + BOB).set({
            circle_id: 'circle1', profile_id: BOB, role: 'member'
        });
        await db.collection('items').doc('item_public').set({
            name: 'Public Item', owner_id: ALICE, visibility: 'public'
        });
        await db.collection('items').doc('item_circle').set({
            name: 'Circle Item', owner_id: ALICE, visibility: 'circles', circle_id: 'circle1'
        });
        await db.collection('items').doc('item_trusted').set({
            name: 'Trusted Item', owner_id: ALICE, visibility: 'trusted', trusted_user_ids: [BOB]
        });
    });

    // Public readable by stranger
    await assertSucceeds(dbFor(CAROL).collection('items').doc('item_public').get());

    // Circle copy readable by member (Bob), denied to stranger (Carol)
    await assertSucceeds(dbFor(BOB).collection('items').doc('item_circle').get());
    await assertFails(dbFor(CAROL).collection('items').doc('item_circle').get());

    // Trusted copy readable by trusted (Bob), denied to stranger (Carol)
    await assertSucceeds(dbFor(BOB).collection('items').doc('item_trusted').get());
    await assertFails(dbFor(CAROL).collection('items').doc('item_trusted').get());
});

await test('requests: creation governed by item request_policy and visibility', async () => {
    await seed(async db => {
        await db.collection('circles').doc('circle1').set({ created_by: ALICE });
        await db.collection('circle_members').doc('circle1_' + BOB).set({
            circle_id: 'circle1', profile_id: BOB, role: 'member'
        });
        await db.collection('items').doc('item_policy_circle').set({
            name: 'Circle Policy Item', owner_id: ALICE, request_policy: 'circle_members', circle_id: 'circle1'
        });
        await db.collection('items').doc('item_policy_trusted').set({
            name: 'Trusted Policy Item', owner_id: ALICE, request_policy: 'trusted_only', trusted_user_ids: [BOB]
        });
    });

    // Circle policy: Member (Bob) succeeds, stranger (Carol) fails
    await assertSucceeds(dbFor(BOB).collection('requests').doc('req_bob_circle').set({
        borrower_id: BOB, lender_id: ALICE, item_id: 'item_policy_circle', status: 'pending'
    }));
    await assertFails(dbFor(CAROL).collection('requests').doc('req_carol_circle').set({
        borrower_id: CAROL, lender_id: ALICE, item_id: 'item_policy_circle', status: 'pending'
    }));

    // Trusted policy: Trusted (Bob) succeeds, non-trusted (Carol) fails
    await assertSucceeds(dbFor(BOB).collection('requests').doc('req_bob_trusted').set({
        borrower_id: BOB, lender_id: ALICE, item_id: 'item_policy_trusted', status: 'pending'
    }));
    await assertFails(dbFor(CAROL).collection('requests').doc('req_carol_trusted').set({
        borrower_id: CAROL, lender_id: ALICE, item_id: 'item_policy_trusted', status: 'pending'
    }));
});

// ------------------------------------------------ circle managers & bans
await test('circle managers: appointed admin can update circle properties, add members, and approve join requests', async () => {
    await seed(async db => {
        await db.collection('circles').doc('c1').set({ name: 'Oak St', created_by: ALICE, is_private: true });
        await db.collection('circle_members').doc('c1_' + ALICE).set({ circle_id: 'c1', profile_id: ALICE, role: 'admin' });
        await db.collection('circle_members').doc('c1_' + BOB).set({ circle_id: 'c1', profile_id: BOB, role: 'admin' });
        await db.collection('circle_join_requests').doc('c1_' + CAROL).set({ circle_id: 'c1', profile_id: CAROL, status: 'pending' });
    });

    // Manager (Bob) can update circle properties (cannot change created_by)
    await assertSucceeds(dbFor(BOB).collection('circles').doc('c1').update({
        description: 'Updated by manager', rules: 'Be kind.'
    }));
    await assertFails(dbFor(BOB).collection('circles').doc('c1').update({
        created_by: BOB
    }));
    // Manager (Bob) cannot delete the circle (creator/superadmin only)
    await assertFails(dbFor(BOB).collection('circles').doc('c1').delete());

    // Manager (Bob) can add Carol as member & delete join request
    await assertSucceeds(dbFor(BOB).collection('circle_members').doc('c1_' + CAROL).set({
        circle_id: 'c1', profile_id: CAROL, role: 'member'
    }));
    await assertSucceeds(dbFor(BOB).collection('circle_join_requests').doc('c1_' + CAROL).delete());

    // Non-manager (Carol) cannot update circle properties
    await assertFails(dbFor(CAROL).collection('circles').doc('c1').update({ description: 'hijack' }));
});

await test('circle bans: manager can ban member, banned user cannot rejoin or request join, cannot ban creator', async () => {
    await seed(async db => {
        await db.collection('circles').doc('c1').set({ name: 'Oak St', created_by: ALICE, is_private: false });
        await db.collection('circle_members').doc('c1_' + BOB).set({ circle_id: 'c1', profile_id: BOB, role: 'admin' });
    });

    // Manager cannot ban circle creator
    await assertFails(dbFor(BOB).collection('circle_bans').doc('c1_' + ALICE).set({
        circle_id: 'c1', profile_id: ALICE, banned_by: BOB, reason: 'nope'
    }));

    // Manager can ban Carol
    await assertSucceeds(dbFor(BOB).collection('circle_bans').doc('c1_' + CAROL).set({
        circle_id: 'c1', profile_id: CAROL, banned_by: BOB, reason: 'Spam'
    }));

    // Banned Carol cannot self-join or create a join request
    await assertFails(dbFor(CAROL).collection('circle_members').doc('c1_' + CAROL).set({
        circle_id: 'c1', profile_id: CAROL, role: 'member'
    }));
    await assertFails(dbFor(CAROL).collection('circle_join_requests').doc('c1_' + CAROL).set({
        circle_id: 'c1', profile_id: CAROL, status: 'pending'
    }));

    // Manager can unban Carol, after which Carol can join
    await assertSucceeds(dbFor(BOB).collection('circle_bans').doc('c1_' + CAROL).delete());
    await assertSucceeds(dbFor(CAROL).collection('circle_members').doc('c1_' + CAROL).set({
        circle_id: 'c1', profile_id: CAROL, role: 'member'
    }));
});

// ------------------------------------------------------------ superadmins
await test('superadmins: regular user cannot self-escalate; superadmin can manage app, circles, flags, and suspend users', async () => {
    const SUPER = 'super-uid';
    await seed(async db => {
        await db.collection('superadmins').doc(SUPER).set({
            uid: SUPER, role: 'superadmin', is_active: true, granted_by: 'cli-script'
        });
        await db.collection('circles').doc('c1').set({ name: 'Oak St', created_by: ALICE, is_private: true });
        await db.collection('profiles').doc(BOB).set({ full_name: 'Bob' });
    });

    // Regular user cannot create own superadmin doc or write feature flags
    await assertFails(dbFor(BOB).collection('superadmins').doc(BOB).set({
        uid: BOB, role: 'superadmin', is_active: true
    }));
    await assertFails(dbFor(BOB).collection('feature_flags').doc('beta').set({ enabled: true }));
    await assertFails(dbFor(BOB).collection('profiles').doc(BOB).update({ is_suspended: false }));

    // Superadmin can manage feature flags, suspend users, update & delete any circle, and grant superadmin
    await assertSucceeds(dbFor(SUPER).collection('feature_flags').doc('beta').set({ enabled: true }));
    await assertSucceeds(dbFor(SUPER).collection('profiles').doc(BOB).update({
        is_suspended: true, suspension_reason: 'Policy violation', suspended_by: SUPER
    }));
    await assertSucceeds(dbFor(SUPER).collection('circles').doc('c1').update({ description: 'Admin edit' }));
    await assertSucceeds(dbFor(SUPER).collection('superadmins').doc(CAROL).set({
        uid: CAROL, role: 'superadmin', is_active: true, granted_by: SUPER
    }));
    // Superadmin cannot deactivate themselves
    await assertFails(dbFor(SUPER).collection('superadmins').doc(SUPER).set({
        uid: SUPER, role: 'superadmin', is_active: false
    }));
    await assertSucceeds(dbFor(SUPER).collection('circles').doc('c1').delete());
});

// ------------------------------------------------------------ universal circles
await test('universal circles: superadmin-only designation; universal listings need a category', async () => {
    const ROOT = 'root-uid';
    await seed(async db => {
        await db.collection('superadmins').doc(ROOT).set({
            uid: ROOT, role: 'superadmin', is_active: true, granted_by: 'cli-script'
        });
        await db.collection('circles').doc('gift').set({
            name: 'The Gift of Giving', created_by: ALICE, is_private: false,
            is_universal: true, preferred_listing_type: 'giveaway'
        });
        await db.collection('circles').doc('hood').set({
            name: 'Oak St', created_by: ALICE, is_private: true, is_universal: false
        });
        await db.collection('circles').doc('hood2').set({
            name: 'Elm St', created_by: ALICE, is_private: true, is_universal: false
        });
    });

    // Creator (not superadmin) cannot create a universal circle or preset its type
    await assertFails(dbFor(ALICE).collection('circles').doc('mine').set({
        name: 'Mine', created_by: ALICE, is_universal: true
    }));
    await assertFails(dbFor(ALICE).collection('circles').doc('mine').set({
        name: 'Mine', created_by: ALICE, preferred_listing_type: 'giveaway'
    }));
    await assertSucceeds(dbFor(ALICE).collection('circles').doc('mine').set({
        name: 'Mine', created_by: ALICE, is_universal: false
    }));

    // Creator cannot flip an existing circle to universal, but can edit other fields
    await assertFails(dbFor(ALICE).collection('circles').doc('hood').update({ is_universal: true }));
    await assertFails(dbFor(ALICE).collection('circles').doc('hood').update({ preferred_listing_type: 'giveaway' }));
    await assertSucceeds(dbFor(ALICE).collection('circles').doc('hood').update({ description: 'still editable' }));

    // Superadmin can designate and preset
    await assertSucceeds(dbFor(ROOT).collection('circles').doc('hood').update({
        is_universal: true, preferred_listing_type: 'giveaway'
    }));

    // Universal listings require a category; non-universal legacy path unchanged
    const base = {
        name: 'Garden hose', owner_id: ALICE, circle_id: 'gift',
        visibility: 'public', listing_type: 'giveaway', is_available: true, status: 'available'
    };
    await assertFails(dbFor(ALICE).collection('items').doc('i1').set({ ...base }));
    await assertFails(dbFor(ALICE).collection('items').doc('i2').set({ ...base, categories: [], category: 'garden' }));
    await assertFails(dbFor(ALICE).collection('items').doc('i2b').set({ ...base, categories: ['garden'] }));
    await assertSucceeds(dbFor(ALICE).collection('items').doc('i3').set({ ...base, categories: ['garden'], category: 'garden' }));
    await assertSucceeds(dbFor(ALICE).collection('items').doc('i4').set({
        name: 'Legacy item', owner_id: ALICE, circle_id: 'hood2', is_available: true
    }));

    // Universal type lock: Gift of Giving (preferred giveaway) rejects other types
    await assertFails(dbFor(ALICE).collection('items').doc('i5').set({
        ...base, listing_type: 'borrow', categories: ['garden'], category: 'garden'
    }));
    await assertFails(dbFor(ALICE).collection('items').doc('i6').set({
        ...base, listing_type: 'swap', categories: ['garden'], category: 'garden'
    }));
    await assertFails(dbFor(ALICE).collection('items').doc('i3').update({ listing_type: 'borrow' }));
    await assertSucceeds(dbFor(ALICE).collection('items').doc('i3').update({ description: 'still giveaway' }));
});

console.log(`\nEMULATOR RULES SUITE: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);