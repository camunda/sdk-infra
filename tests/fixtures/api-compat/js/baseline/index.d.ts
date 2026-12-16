// Published 1.x API of a tiny SDK, compared by the JS SDK's real comparator in
// .github/workflows/sdk-api-compat-selftest.yml.
export interface CreateJobRequest {
  type: string;
}
export declare class Client {
  constructor(baseUrl: string);
  createJob(request: CreateJobRequest): Promise<string>;
}
export declare function connect(baseUrl: string): Client;
