// Registers the cloud provider modules. Each provider area adds one line here
// (e.g. `registerCloudProvider(awsModule);`).
import { awsModule } from '../aws/provider';
import { azureModule } from '../azure/module';
import { gcpModule } from '../gcp/module';
import { cloudProviderModule, registerCloudProvider } from './registry';

let registered = false;

export function registerCloudModules(): void {
  if (registered) return;
  registered = true;
  // A module registered earlier (a test double) wins.
  if (!cloudProviderModule('aws')) registerCloudProvider(awsModule);
  if (!cloudProviderModule('gcp')) registerCloudProvider(gcpModule);
  if (!cloudProviderModule('azure')) registerCloudProvider(azureModule);
}
