/**
 * @fileoverview Parliamentary references carried by federal and state gazette entries.
 * @module services/ris/parliamentary-materials
 */
import { z } from 'zod';

const reference = z.union([
  z.string().describe('State reference as published by the Landtag.'),
  z.array(z.string()).describe('Federal references in filed order, including singletons.'),
]);

/** RIS uses scalar identifiers on state acts and wrapped lists on federal acts. */
export const parliamentaryMaterials = z.object({
  Gesetzgebungsperiode: z
    .string()
    .optional()
    .describe(
      'Legislative period as published. Pair it with the federal bill or motion number to find the item at the Austrian Parliament.',
    ),
  Regierungsvorlage: reference
    .optional()
    .describe(
      'Government bill number or federal list of bill numbers within the legislative period.',
    ),
  Initiativantrag: reference
    .optional()
    .describe(
      'Member motion number or federal list of motion numbers within the legislative period.',
    ),
  AusschussberichtNationalrat: z
    .array(z.string())
    .optional()
    .describe('Nationalrat committee report numbers in filed order.'),
  DatumNationalrat: z.string().optional().describe('Date of the Nationalrat sitting.'),
  NummerNationalrat: z.string().optional().describe('Nationalrat sitting number.'),
  Aenderung: z
    .array(z.string())
    .optional()
    .describe('Bundesrat item numbers filed under Aenderung.'),
  AusschussberichtBundesrat: z
    .array(z.string())
    .optional()
    .describe('Bundesrat committee report numbers in filed order.'),
  DatumBundesrat: z.string().optional().describe('Date of the Bundesrat sitting.'),
  NummerBundesrat: z.string().optional().describe('Bundesrat sitting number.'),
  Einspruch: z.array(z.string()).optional().describe('Bundesrat objection numbers in filed order.'),
  AusschussberichtNachEinspruch: z
    .array(z.string())
    .optional()
    .describe(
      'Nationalrat committee report numbers following a Bundesrat objection, in filed order.',
    ),
  ParlamentarischeMaterialienNationalrat: z
    .string()
    .optional()
    .describe('Nationalrat references as printed in the older federal gazette.'),
  ParlamentarischeMaterialienBundesrat: z
    .string()
    .optional()
    .describe('Bundesrat references as printed in the older federal gazette.'),
  BeschlussDatum: z.string().optional().describe('Date of the Landtag resolution.'),
  Sitzungsnummer: z.string().optional().describe('Landtag sitting as cited by the state.'),
  SitzungsnummerLink: z.string().optional().describe('Link to the Landtag sitting.'),
  RegierungsvorlageLink: z.string().optional().describe('Link to the state government bill.'),
  InitiativantragLink: z.string().optional().describe('Link to the state motion.'),
  Ausschussbericht: z.string().optional().describe('State committee report reference.'),
  AusschussberichtLink: z.string().optional().describe('Link to the state committee report.'),
  Ausschussvorlage: z.string().optional().describe('State committee submission reference.'),
  AusschussvorlageLink: z.string().optional().describe('Link to the state committee submission.'),
  Abaenderungsantrag: z.string().optional().describe('State amendment motion reference.'),
  AbaenderungsantragLink: z.string().optional().describe('Link to the state amendment motion.'),
  Materialien: z.string().optional().describe('Other state parliamentary materials as cited.'),
  MaterialienLink: z.string().optional().describe('Link to the state parliamentary materials.'),
});

/** The field names are RIS labels so references can be matched directly to the source. */
export type ParliamentaryMaterials = z.infer<typeof parliamentaryMaterials>;
