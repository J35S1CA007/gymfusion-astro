const INJURY_VALUES = [
  "previous_recovered",
  "previous_limitation",
  "current_injury",
  "no_issues",
  "chronic_condition",
  "something_else",
] as const;

const NEEDS_VALUES = [
  "disability",
  "health_condition",
  "neurodivergence",
  "other_factor",
  "none",
] as const;

const ANSWER_FIELDS = ["injuries", "injuryDetails", "needs", "needsDetails"] as const;
const PART3_V4_ANSWER_FIELDS = ["needs", "needsDetails", "additionalSupportChoice", "additionalSupportDetails", "accuracyDeclaration"] as const;

type Part3Answers = {
  injuries: string[];
  injuryDetails: string;
  needs: string[];
  needsDetails: string;
};

type Part3FormV4Answers = {
  needs: string[];
  needsDetails: string;
  additionalSupportChoice: "yes" | "no";
  additionalSupportDetails: string;
  accuracyDeclaration: ["yes"];
};

type Part3CanonicalPayloadBase = {
  formPart: 3;
  submissionID: string;
  normalizedAnswers: Array<{ fieldName: string; value: unknown }>;
  calculatedFields: Record<string, never>;
  conditionalFollowups: [];
};

export type Part3CanonicalPayload = Part3CanonicalPayloadBase & (
  | {
    formVersion: 1;
    answers: Part3Answers;
    healthInformationAcknowledgement?: never;
    signatureDataUrl?: never;
    signatureMethod?: never;
  }
  | {
    formVersion: 4;
    answers: Part3FormV4Answers;
    healthInformationAcknowledgement: {
    healthInformationFirstName: string;
    healthInformationLastName: string;
    healthInformationDate: string;
    healthInformationConsent: "yes";
    };
    signatureDataUrl: string;
    signatureMethod: "Digital" | "Written";
  }
);

export type Part3ValidationResult =
  | { ok: true; payload: Part3CanonicalPayload }
  | { ok: false; code: "INVALID_PART3_CONTRACT" };

const invalid = (): Part3ValidationResult => ({ ok: false, code: "INVALID_PART3_CONTRACT" });

function hasExpectedVersion(value: unknown, expected: number): boolean {
  return value === expected || value === String(expected);
}

function normalizeSelections(value: unknown, allowed: readonly string[]): string[] | undefined {
  if (!Array.isArray(value)) return undefined;

  const selected: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !allowed.includes(item)) return undefined;
    if (selected.includes(item)) return undefined;
    selected.push(item);
  }
  return selected;
}

function normalizeOptionalDetail(value: unknown): string | undefined {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return undefined;
  return value.trim();
}

function hasRequiredLength(value: string, minimum: number, maximum: number): boolean {
  return value.length >= minimum && value.length <= maximum;
}

function hasOnlyActiveAnswerFields(value: Record<string, unknown>): boolean {
  return Object.keys(value).every((key) => (ANSWER_FIELDS as readonly string[]).includes(key));
}

export function normalizeAndValidatePart3Payload(input: unknown): Part3ValidationResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) return invalid();

  const raw = input as Record<string, unknown>;
  if (!hasExpectedVersion(raw.formPart, 3) || ![1, 4].some((version) => hasExpectedVersion(raw.formVersion, version))) return invalid();
  if (typeof raw.submissionID !== "string" || !raw.submissionID.trim()) return invalid();

  if (hasExpectedVersion(raw.formVersion, 4)) {
    const rawAnswers = raw.answers;
    if (!rawAnswers || typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) return invalid();
    const answerValues = rawAnswers as Record<string, unknown>;
    if (Object.keys(answerValues).length !== PART3_V4_ANSWER_FIELDS.length
      || Object.keys(answerValues).some((key) => !(PART3_V4_ANSWER_FIELDS as readonly string[]).includes(key))) return invalid();
    const needs = normalizeSelections(answerValues.needs, NEEDS_VALUES);
    const needsDetails = normalizeOptionalDetail(answerValues.needsDetails);
    const additionalSupportChoice = answerValues.additionalSupportChoice;
    const additionalSupportDetails = normalizeOptionalDetail(answerValues.additionalSupportDetails);
    if (!needs || needsDetails === undefined || additionalSupportDetails === undefined
      || (additionalSupportChoice !== "yes" && additionalSupportChoice !== "no")
      || !Array.isArray(answerValues.accuracyDeclaration) || answerValues.accuracyDeclaration.length !== 1 || answerValues.accuracyDeclaration[0] !== "yes") return invalid();
    if (needs.includes("none") && needs.length > 1) return invalid();
    const needsRequiresDetails = needs.some((value) => value !== "none");
    if (needsRequiresDetails && !hasRequiredLength(needsDetails, 30, 500)) return invalid();
    if (additionalSupportChoice === "yes" && !hasRequiredLength(additionalSupportDetails, 30, 350)
      || additionalSupportChoice === "no" && additionalSupportDetails !== "") return invalid();

    const rawAcknowledgement = raw.healthInformationAcknowledgement;
    const acknowledgementFields = ["healthInformationConsent", "healthInformationDate", "healthInformationFirstName", "healthInformationLastName"];
    if (!rawAcknowledgement || typeof rawAcknowledgement !== "object" || Array.isArray(rawAcknowledgement)) return invalid();
    const acknowledgement = rawAcknowledgement as Record<string, unknown>;
    if (Object.keys(acknowledgement).length !== acknowledgementFields.length
      || Object.keys(acknowledgement).some((key) => !acknowledgementFields.includes(key))) return invalid();
    const firstName = typeof acknowledgement.healthInformationFirstName === "string" ? acknowledgement.healthInformationFirstName.trim() : "";
    const lastName = typeof acknowledgement.healthInformationLastName === "string" ? acknowledgement.healthInformationLastName.trim() : "";
    const date = acknowledgement.healthInformationDate;
    if (!firstName || !lastName || acknowledgement.healthInformationConsent !== "yes"
      || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)
      || !Number.isFinite(Date.parse(`${date}T00:00:00.000Z`))
      || new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date) return invalid();
    if (typeof raw.signatureDataUrl !== "string" || !raw.signatureDataUrl.trim()
      || raw.signatureMethod !== "Digital" && raw.signatureMethod !== "Written") return invalid();

    const answers: Part3FormV4Answers = {
      needs,
      needsDetails: needsRequiresDetails ? needsDetails : "",
      additionalSupportChoice,
      additionalSupportDetails: additionalSupportChoice === "yes" ? additionalSupportDetails : "",
      accuracyDeclaration: ["yes"],
    };
    return {
      ok: true,
      payload: {
        formPart: 3,
        formVersion: 4,
        submissionID: raw.submissionID.trim(),
        answers,
        healthInformationAcknowledgement: {
          healthInformationFirstName: firstName,
          healthInformationLastName: lastName,
          healthInformationDate: date,
          healthInformationConsent: "yes",
        },
        signatureDataUrl: raw.signatureDataUrl.trim(),
        signatureMethod: raw.signatureMethod,
        normalizedAnswers: PART3_V4_ANSWER_FIELDS.map((fieldName) => ({ fieldName, value: answers[fieldName as keyof Part3FormV4Answers] })),
        calculatedFields: {},
        conditionalFollowups: [],
      },
    };
  }

  const rawAnswers = raw.answers;
  if (!rawAnswers || typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) return invalid();
  const answerValues = rawAnswers as Record<string, unknown>;
  if (!hasOnlyActiveAnswerFields(answerValues)) return invalid();

  const injuries = normalizeSelections(answerValues.injuries, INJURY_VALUES);
  const needs = normalizeSelections(answerValues.needs, NEEDS_VALUES);
  if (!injuries || !needs) return invalid();

  const injuryDetails = normalizeOptionalDetail(answerValues.injuryDetails);
  const needsDetails = normalizeOptionalDetail(answerValues.needsDetails);
  if (injuryDetails === undefined || needsDetails === undefined) return invalid();

  if (injuries.includes("no_issues") && injuries.length > 1) return invalid();
  if (needs.includes("none") && needs.length > 1) return invalid();

  const injuryRequiresDetails = injuries.some((value) => value !== "no_issues");
  const needsRequiresDetails = needs.some((value) => value !== "none");
  if (injuryRequiresDetails && !hasRequiredLength(injuryDetails, 30, 350)) return invalid();
  if (needsRequiresDetails && !hasRequiredLength(needsDetails, 30, 500)) return invalid();

  const answers: Part3Answers = {
    injuries,
    injuryDetails: injuryRequiresDetails ? injuryDetails : "",
    needs,
    needsDetails: needsRequiresDetails ? needsDetails : "",
  };

  return {
    ok: true,
    payload: {
      formPart: 3,
      formVersion: 1,
      submissionID: raw.submissionID.trim(),
      answers,
      normalizedAnswers: ANSWER_FIELDS.map((fieldName) => ({ fieldName, value: answers[fieldName] })),
      calculatedFields: {},
      conditionalFollowups: [],
    },
  };
}
