import { network, artifacts } from "hardhat";
import { keccak256, stringToHex } from "viem";

const DETERMINISTIC_DEPLOYER =
  "0x4e59b44847b379578588920cA78FbF26c0B4956C";

async function main() {
  const { viem } = await network.connect();

  const publicClient = await viem.getPublicClient();
  const [walletClient] = await viem.getWalletClients();

  console.log("Deployer:", walletClient.account.address);

  const artifact = await artifacts.readArtifact("PylExFactory");

  const bytecode = artifact.bytecode as `0x${string}`;

  const salt = keccak256(stringToHex("pylex-factory-v1"));

  // CREATE2 calldata = salt (32 bytes) + creationCode
  const deployData = (salt + bytecode.slice(2)) as `0x${string}`;

  const hash = await walletClient.sendTransaction({
    to: DETERMINISTIC_DEPLOYER,
    data: deployData,
  });

  console.log("Tx:", hash);

  await publicClient.waitForTransactionReceipt({ hash });

  // Предвычисление адреса
  const bytecodeHash = keccak256(bytecode);

  const predictedAddress = `0x${keccak256(
    `0xff${DETERMINISTIC_DEPLOYER.slice(2)}${salt.slice(2)}${bytecodeHash.slice(2)}`
  ).slice(-40)}`;

  console.log("Predicted address:", predictedAddress);
}

main().catch(console.error);
