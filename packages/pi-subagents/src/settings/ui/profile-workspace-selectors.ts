import type { SearchableSelectPageChoice } from "pi-cosmic-ui/manager/searchable-select";

export const selectChoice = <A>(
  value: string,
  label: string,
  description: string,
  payload: A,
  searchText = `${value} ${label} ${description}`,
): SearchableSelectPageChoice<A> => ({ value, item: { value, label, description }, searchText, payload });
