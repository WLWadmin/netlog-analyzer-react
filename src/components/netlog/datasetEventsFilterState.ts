export interface DatasetEventsFilterState {
  errorOnly: boolean;
  sourceIdFilter: string;
  sourceChainIdFilter: string;
  typeIdFilter: string;
  typeNameFilter: string;
  sourceTypeNameFilter: string;
  phaseFilter: string;
  startTimeFilter: string;
  endTimeFilter: string;
  searchTextFilter: string;
  pageSize: number;
}

export const DEFAULT_DATASET_EVENTS_FILTER_STATE: DatasetEventsFilterState = {
  errorOnly: false,
  sourceIdFilter: '',
  sourceChainIdFilter: '',
  typeIdFilter: '',
  typeNameFilter: '',
  sourceTypeNameFilter: '',
  phaseFilter: '',
  startTimeFilter: '',
  endTimeFilter: '',
  searchTextFilter: '',
  pageSize: 100,
};
