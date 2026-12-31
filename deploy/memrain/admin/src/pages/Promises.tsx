import { api } from "../api.ts";
import { PromisesPage as Page } from "../components/PromiseList.tsx";

/** #promises: every open promise of the owner; what was set aside is under Problems. */
export const PromisesPage = ({ param }: { param: string | null }) => <Page param={param} load={api.promises} act={api.actOnPromise} setAsideHref="#notifications" />;
