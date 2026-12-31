/** Repository of an image reference: the tag (after the last `/`) and any digest dropped. */
export const imageRepository = (image: string): string =>
  image.replace(/@.*$/, "").replace(/:[^/:]*$/, "");

/** Published variant suffix of the agent image (`-go`, `-python`, `-go-python`) in a tag. */
const variantOf = (image: string): string => {
  if (image.includes("@")) return "";
  const tag = image.slice(imageRepository(image).length + 1);
  return /-(go-python|go|python)$/.exec(tag)?.[0] ?? "";
};

/**
 * Environments built on the Overlord agent image follow the controller: whatever tag the
 * environment was saved with, its Pods run the agent image of this release, keeping the
 * toolchain variant. Any other image is used as written.
 */
export function followAgentImage(image: string, agentImage: string | undefined): string {
  if (!agentImage || imageRepository(image) !== imageRepository(agentImage)) return image;
  return `${agentImage}${variantOf(image)}`;
}
