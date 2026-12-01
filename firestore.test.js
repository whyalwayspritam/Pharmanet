const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE_UID = "alice_admin_123";
const BOB_UID = "bob_other_456";
const SUPER_ADMIN_EMAIL = "fullstackdeveloperpritam@gmail.com";

const [emulatorHost, emulatorPortStr] = (
  process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085"
).split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

function pastDate(msOffset = 5000) {
  return new Date(Date.now() - msOffset);
}

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

test("Unauthenticated user: denied read and write across collections", async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  await assertFails(unauthDb.collection("hospitals").get());
  await assertFails(unauthDb.collection("patients").get());
  await assertFails(
    unauthDb.collection("hospitals").doc("hosp_1").set({
      ownerId: ALICE_UID,
      name: "Rogue Hospital",
      code: "RGH",
      status: "ACTIVE",
      subscriptionPlan: "ENTERPRISE",
      city: "Seattle",
      address: "100 Main St",
      phone: "555-0100",
      workingHours: "24/7",
      monthlyRevenue: 10000,
      demoRecord: false,
      createdAt: pastDate(),
      updatedAt: pastDate(),
    })
  );
});

test("UserProfile: strict self isolation, valid create/update, rejects ghost fields and cross-user access", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const ts = pastDate();

  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).set({
      userId: ALICE_UID,
      displayName: "Dr. Alice",
      activeRole: "SUPER_ADMIN",
      activeHospitalId: "ALL",
      subscriptionTier: "ENTERPRISE",
      notificationsEnabled: true,
      mfaEnabled: true,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Partial update of activeRole and activeHospitalId
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).update({
      activeRole: "PHARMACIST",
      activeHospitalId: "hosp_1",
      updatedAt: pastDate(1000),
    })
  );

  // Reject ghost field
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).update({
      isAdmin: true,
      updatedAt: pastDate(500),
    })
  );

  // Cross-user read/write denied
  await assertFails(bobDb.collection("users").doc(ALICE_UID).get());
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).update({
      displayName: "Hijacked",
      updatedAt: pastDate(500),
    })
  );
});

test("Hospitals & multi-tenant isolation: owner create/update/query succeed, unfiltered and cross-user fail", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const ts = pastDate();

  await assertSucceeds(
    aliceDb.collection("hospitals").doc("hosp_metro").set({
      ownerId: ALICE_UID,
      name: "PharmaNet Metro Medical Center",
      code: "PMMC",
      status: "ACTIVE",
      subscriptionPlan: "ENTERPRISE",
      city: "San Francisco",
      address: "450 Mission Medical Blvd",
      phone: "+1-415-555-0199",
      email: "ops@metromedical.org",
      workingHours: "24/7 Emergency & OPD",
      monthlyRevenue: 485000.0,
      demoRecord: true,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Reject @DocumentId "id" key on create
  await assertFails(
    aliceDb.collection("hospitals").doc("hosp_bad").set({
      id: "hosp_bad",
      ownerId: ALICE_UID,
      name: "Bad Hospital",
      code: "BAD",
      status: "ACTIVE",
      subscriptionPlan: "PRO",
      city: "Austin",
      address: "10 Elm",
      phone: "555-0102",
      workingHours: "8am-8pm",
      monthlyRevenue: 1000,
      demoRecord: false,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Reject future timestamp
  await assertFails(
    aliceDb.collection("hospitals").doc("hosp_future").set({
      ownerId: ALICE_UID,
      name: "Future Hospital",
      code: "FUT",
      status: "ACTIVE",
      subscriptionPlan: "PRO",
      city: "Austin",
      address: "10 Elm",
      phone: "555-0102",
      workingHours: "8am-8pm",
      monthlyRevenue: 1000,
      demoRecord: false,
      createdAt: new Date(Date.now() + 60000),
      updatedAt: new Date(Date.now() + 60000),
    })
  );

  // Filtered query matching Kotlin repository succeeds
  await assertSucceeds(
    aliceDb.collection("hospitals").where("ownerId", "==", ALICE_UID).get()
  );

  // Unfiltered list query fails
  await assertFails(aliceDb.collection("hospitals").get());

  // Bob cannot read or mutate Alice's hospital
  await assertFails(bobDb.collection("hospitals").doc("hosp_metro").get());
  await assertFails(
    bobDb.collection("hospitals").where("ownerId", "==", ALICE_UID).get()
  );
  await assertFails(
    bobDb.collection("hospitals").doc("hosp_metro").update({
      status: "SUSPENDED",
      updatedAt: pastDate(500),
    })
  );
});

test("Hospital-scoped collections enforce parent hospital existence, ownership, and terminal state locking", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const ts = pastDate(10000);

  await assertSucceeds(
    aliceDb.collection("hospitals").doc("hosp_1").set({
      ownerId: ALICE_UID,
      name: "Apex Care Hospital",
      code: "APEX",
      status: "ACTIVE",
      subscriptionPlan: "ENTERPRISE",
      city: "Boston",
      address: "200 Beacon St",
      phone: "617-555-0140",
      workingHours: "24/7",
      monthlyRevenue: 310000.0,
      demoRecord: false,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Orphaned patient referencing nonexistent hospital fails
  await assertFails(
    aliceDb.collection("patients").doc("pat_orphan").set({
      ownerId: ALICE_UID,
      hospitalId: "hosp_missing",
      mrn: "MRN-0001",
      fullName: "John Doe",
      age: 34,
      gender: "MALE",
      bloodGroup: "O+",
      phone: "555-0101",
      emergencyContact: "Jane Doe 555-0102",
      allergies: ["Penicillin"],
      medicalHistory: "Asthma",
      status: "ACTIVE",
      demoRecord: false,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Bob trying to inject a patient into Alice's hospital fails
  await assertFails(
    bobDb.collection("patients").doc("pat_hijack").set({
      ownerId: BOB_UID,
      hospitalId: "hosp_1",
      mrn: "MRN-9999",
      fullName: "Mallory",
      age: 40,
      gender: "FEMALE",
      bloodGroup: "A+",
      phone: "555-0199",
      emergencyContact: "None 555-0000",
      allergies: [],
      medicalHistory: "",
      status: "ACTIVE",
      demoRecord: false,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Valid patient, doctor, medicine, appointment, lab order, bed, invoice, employee, inventory, clinical_op, audit_log
  await assertSucceeds(
    aliceDb.collection("patients").doc("pat_1").set({
      ownerId: ALICE_UID,
      hospitalId: "hosp_1",
      mrn: "MRN-1001",
      fullName: "Elena Rostova",
      age: 32,
      gender: "FEMALE",
      bloodGroup: "A+",
      phone: "617-555-0188",
      emergencyContact: "Viktor 617-555-0189",
      allergies: ["Sulfa"],
      medicalHistory: "Mild hypertension",
      status: "ACTIVE",
      demoRecord: false,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  await assertSucceeds(
    aliceDb.collection("appointments").doc("appt_1").set({
      ownerId: ALICE_UID,
      hospitalId: "hosp_1",
      patientId: "pat_1",
      patientName: "Elena Rostova",
      doctorId: "doc_1",
      doctorName: "Dr. Aris Thorne",
      department: "Cardiology",
      slotDate: "2026-11-28",
      slotTime: "10:30 AM",
      tokenNumber: 1,
      visitType: "OPD",
      status: "CONFIRMED",
      diagnosis: "",
      prescriptionSummary: "",
      demoRecord: false,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Transition appointment to COMPLETED
  await assertSucceeds(
    aliceDb.collection("appointments").doc("appt_1").update({
      status: "COMPLETED",
      diagnosis: "Stage 1 Hypertension",
      prescriptionSummary: "Amlodipine 5mg OD",
      updatedAt: pastDate(2000),
    })
  );

  // Terminal state locking: regular owner update on COMPLETED appointment is denied
  await assertFails(
    aliceDb.collection("appointments").doc("appt_1").update({
      status: "CONFIRMED",
      updatedAt: pastDate(1000),
    })
  );

  // Audit log is append-only (update denied even for owner)
  await assertSucceeds(
    aliceDb.collection("audit_logs").doc("log_1").set({
      ownerId: ALICE_UID,
      hospitalId: "hosp_1",
      actorEmail: "alice@hospital.org",
      actorRole: "HOSPITAL_ADMIN",
      action: "CREATE_PATIENT",
      module: "Patients",
      details: "Registered Elena Rostova (MRN-1001)",
      severity: "INFO",
      demoRecord: false,
      createdAt: ts,
      updatedAt: ts,
    })
  );
  await assertFails(
    aliceDb.collection("audit_logs").doc("log_1").update({
      details: "Tampered audit log",
      updatedAt: pastDate(500),
    })
  );
});

test("Email spoofing test: unverified super admin email denied cross-user read", async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().collection("hospitals").doc("hosp_secret").set({
      ownerId: ALICE_UID,
      name: "Secret Clinic",
      code: "SEC",
      status: "ACTIVE",
      subscriptionPlan: "CLINIC",
      city: "Denver",
      address: "123 Pine",
      phone: "303-555-0100",
      workingHours: "9am-5pm",
      monthlyRevenue: 50000,
      demoRecord: false,
      createdAt: pastDate(10000),
      updatedAt: pastDate(10000),
    });
  });

  // Spoofed email with email_verified: false MUST fail
  const spoofedDb = testEnv
    .authenticatedContext("spoof_uid", {
      email: SUPER_ADMIN_EMAIL,
      email_verified: false,
    })
    .firestore();
  await assertFails(spoofedDb.collection("hospitals").doc("hosp_secret").get());

  // Verified super admin email succeeds
  const verifiedAdminDb = testEnv
    .authenticatedContext("admin_uid", {
      email: SUPER_ADMIN_EMAIL,
      email_verified: true,
    })
    .firestore();
  await assertSucceeds(verifiedAdminDb.collection("hospitals").doc("hosp_secret").get());
});
