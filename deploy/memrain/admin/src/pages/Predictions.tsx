import { api } from "../api.ts";
import { PredictionsPage as Page } from "../components/PredictionList.tsx";

/** The predictions in the notes. */
export const PredictionsPage = ({ param }: { param: string | null }) => <Page param={param} calls={api.predictions} />;
