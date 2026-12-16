/** Transport capability/privacy only; the model owns screen relevance and intent. */
export function canUseSinglePassScreenAnswer(policy: {
    review: boolean;
    supportsImages: boolean;
    localTransport: boolean;
    localOnly: boolean;
    privateVision: boolean;
    allowCloudScreenshots: boolean;
}): boolean {
    return !policy.review && policy.supportsImages && (policy.localTransport || (
        !policy.localOnly && !policy.privateVision && policy.allowCloudScreenshots
    ));
}
