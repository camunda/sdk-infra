// Breaks against ../baseline: a new required request field and a removed function.
export interface CreateJobRequest {
  type: string;
  tenantId: string;
}
export declare class Client {
  constructor(baseUrl: string);
  createJob(request: CreateJobRequest): Promise<string>;
}
