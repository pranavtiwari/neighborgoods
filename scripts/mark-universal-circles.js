/**
 * Mark Universal Circles Script
 *
 * Stamps `is_universal` (+ optional `preferred_listing_type`) on existing
 * circles so any signed-in user can browse/list/transact in them without
 * joining. See docs/universal-circles.md.
 *
 * Defaults are DRY-RUN: nothing is written unless --apply is passed.
 * Runs with the Admin SDK, so it bypasses Firestore rules — only run it
 * as a superadmin/operator.
 *
 * Usage:
 *   node scripts/mark-universal-circles.js                 # preview both launch circles
 *   node scripts/mark-universal-circles.js --apply         # write
 *   node scripts/mark-universal-circles.js --slug=the-gift-of-giving --apply
 *   node scripts/mark-universal-circles.js --name="The Gift of Giving" --type=giveaway --apply
 *   node scripts/mark-universal-circles.js --slug=book-shelf --type=borrow --apply
 *   node scripts/mark-universal-circles.js --unmark --slug=<slug> --apply   # revert
 *
 * Options:
 *   --slug=<slug>        Circle slug to target (repeatable matching by slug field)
 *   --name=<name>        Circle name to target (exact, case-insensitive)
 *   --id=<circleId>      Target by document id
 *   --type=<borrow|giveaway|swap|any>  preferred_listing_type to stamp (default per target)
 *   --unmark             Set is_universal=false instead of true
 *   --apply              Actually write (default: dry-run preview)
 *   --project=<id>       Firebase project (default: shareinstead)
 *   --service-account=<path>
 */
import fs from 'fs';
import { pathToFileURL } from 'url';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const LAUNCH_TARGETS = [
    { slug: 'book-shelf', name: 'Book Shelf', type: 'borrow' },
    { slug: 'the-gift-of-giving', name: 'The Gift of Giving', type: 'giveaway' }
];

export function parseArgs(argv = process.argv.slice(2)) {
    const getFlag = (name) => {
        const prefix = `--${name}=`;
        const hit = argv.find(a => a.startsWith(prefix));
        if (hit) return hit.slice(prefix.length).trim();
        const idx = argv.indexOf(`--${name}`);
        if (idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith('-')) return argv[idx + 1].trim();
        return null;
    };
    return {
        slug: getFlag('slug'),
        name: getFlag('name'),
        id: getFlag('id'),
        type: getFlag('type'),
        unmark: argv.includes('--unmark'),
        apply: argv.includes('--apply'),
        project: getFlag('project') || process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT || 'shareinstead',
        serviceAccount: getFlag('service-account') || process.env.GOOGLE_APPLICATION_CREDENTIALS || null,
        help: argv.includes('--help') || argv.includes('-h')
    };
}

function printUsage() {
    console.log(`
Mark Universal Circles — stamps is_universal on circles (dry-run unless --apply).

Usage:
  node scripts/mark-universal-circles.js [--apply]
  node scripts/mark-universal-circles.js --slug=<slug> --type=<borrow|giveaway|swap|any> [--apply]
  node scripts/mark-universal-circles.js --name="<Circle Name>" [--apply]
  node scripts/mark-universal-circles.js --id=<circleId> [--unmark] [--apply]

With no selector, targets the launch defaults: Book Shelf (borrow) and
The Gift of Giving (giveaway), matched by slug first, then name.
`);
}

function initAdmin({ project, serviceAccount }) {
    if (getApps().length === 0) {
        const options = { projectId: project };
        if (serviceAccount && fs.existsSync(serviceAccount)) {
            options.credential = cert(JSON.parse(fs.readFileSync(serviceAccount, 'utf8')));
        }
        initializeApp(options);
    }
    return getFirestore();
}

async function findCircle(db, target) {
    if (target.id) {
        const snap = await db.collection('circles').doc(target.id).get();
        return snap.exists ? { id: snap.id, ...snap.data() } : null;
    }
    if (target.slug) {
        const snap = await db.collection('circles').where('slug', '==', target.slug).limit(1).get();
        if (!snap.empty) return { id: snap.docs[0].id, ...snap.docs[0].data() };
    }
    if (target.name) {
        const snap = await db.collection('circles').get();
        const hit = snap.docs.find(d => String(d.data().name || '').trim().toLowerCase() === target.name.trim().toLowerCase());
        if (hit) return { id: hit.id, ...hit.data() };
    }
    return null;
}

async function main() {
    const args = parseArgs();
    if (args.help) { printUsage(); return; }

    const hasSelector = !!(args.slug || args.name || args.id);
    const targets = hasSelector
        ? [{ slug: args.slug || undefined, name: args.name || undefined, id: args.id || undefined, type: args.type || 'any' }]
        : LAUNCH_TARGETS.map(t => ({ ...t, type: args.type || t.type }));

    const db = initAdmin(args);
    console.log(`Project: ${args.project} | mode: ${args.apply ? 'APPLY (writing)' : 'DRY-RUN (preview only)'}\n`);

    let matched = 0;
    for (const target of targets) {
        const label = target.id || target.slug || target.name;
        const circle = await findCircle(db, target);
        if (!circle) {
            console.log(`NOT FOUND: ${label} — create the circle first (see docs/universal-circles.md rollout).`);
            continue;
        }
        matched += 1;
        const preferred = args.unmark
            ? null
            : (target.type && target.type !== 'any' ? target.type : (circle.preferred_listing_type || null));
        const patch = {
            is_universal: !args.unmark,
            preferred_listing_type: preferred,
            universal_updated_at: FieldValue.serverTimestamp(),
            universal_updated_by: 'mark-universal-circles-cli'
        };
        console.log(`${args.unmark ? 'UNMARK' : 'MARK  '} ${circle.name} (${circle.id}, slug=${circle.slug || '-'})` +
            ` is_universal=${circle.is_universal === true} -> ${patch.is_universal}` +
            ` preferred_listing_type=${circle.preferred_listing_type || 'null'} -> ${preferred || 'null'}`);
        if (args.apply) {
            await db.collection('circles').doc(circle.id).set(patch, { merge: true });
            console.log('  written.');
        }
    }

    console.log(`\n${matched} circle(s) matched.` +
        (args.apply ? '' : '\nDry-run only — re-run with --apply to write.'));
    if (!args.apply) process.exitCode = 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(err => { console.error(err); process.exit(1); });
}
