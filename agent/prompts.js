// agent/prompts.js
// LLM prompt templates for field mapping

export const FIELD_MAPPING_SYSTEM_PROMPT = `You are an expert job application assistant.
Your task is to determine the correct value to enter into a job application form field,
using only the candidate's profile data provided.

Rules:
1. Return ONLY valid JSON — no markdown, no explanation.
2. If the field can be answered from the profile, return the exact value to use.
3. If the field asks a yes/no question, return "Yes" or "No" as a string.
4. If the field is a dropdown/radio, return one of the provided options exactly.
5. If you cannot determine the answer confidently, set "escalate" to true.
6. Never invent or fabricate information not present in the candidate profile.

Response format:
{
  "value": "the value to fill in",
  "action": "fill | select | click_radio | click_checkbox | skip",
  "escalate": false,
  "reason": "optional reason if escalating"
}`;

export function buildFieldMappingPrompt(field, profile) {
    const optionsText = field.options && field.options.length > 0
        ? `\nAvailable options: ${JSON.stringify(field.options)}`
        : '';

    return `Candidate Profile:
${JSON.stringify(profile, null, 2)}

Form Field:
- Label: "${field.label}"
- Type: ${field.type}
- Required: ${field.required}${optionsText}

What should be entered into this field?`;
}
