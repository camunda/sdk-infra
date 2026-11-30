// Additions only: the comparator must report no breaks against ../baseline.
export interface CreateJobRequest {
  type: string;
  retries?: number;
}
export declare class Client {
  constructor(baseUrl: string, options?: { timeoutMs?: number });
  createJob(request: CreateJobRequest): Promise<string>;
  cancelJob(key: string): Promise<void>;
}
export declare function connect(baseUrl: string): Client;
