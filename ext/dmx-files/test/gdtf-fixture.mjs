/** A small GDTF package for the integration test: a stored ZIP builder, the description, a 1×1 PNG. */
import zlib from 'node:zlib';

/** A stored (uncompressed) ZIP of { name: Buffer|string }. */
export function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const body = Buffer.from(data);
    const fname = Buffer.from(name);
    const crc = zlib.crc32(body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(fname.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(body.length, 24);
    cen.writeUInt16LE(fname.length, 28);
    cen.writeUInt32LE(offset, 42);
    locals.push(local, fname, body);
    central.push(cen, fname);
    offset += 30 + fname.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

export const GDTF_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GDTF DataVersion="1.2">
 <FixtureType Name="Test Spot" Manufacturer="Acme" Thumbnail="thumb" FixtureTypeID="308EA87D-7164-42DE-8106-A6D273F57A52">
  <AttributeDefinitions>
   <FeatureGroups>
    <FeatureGroup Name="Dim" Pretty="Dimmer"><Feature Name="Dimmer"/></FeatureGroup>
    <FeatureGroup Name="Gbo" Pretty="Gobo"><Feature Name="Gobo1"/></FeatureGroup>
   </FeatureGroups>
   <Attributes>
    <Attribute Name="Dimmer" Feature="Dim.Dimmer"/>
    <Attribute Name="Gobo1" Feature="Gbo.Gobo1"/>
   </Attributes>
  </AttributeDefinitions>
  <Wheels><Wheel Name="Gobo Wheel"><Slot Name="Open"/><Slot Name="Gobo A" MediaFileName="goboa"/></Wheel></Wheels>
  <DMXModes>
   <DMXMode Name="Standard">
    <DMXChannels>
     <DMXChannel Offset="1" Default="0/1"><LogicalChannel Attribute="Dimmer"><ChannelFunction DMXFrom="0/1" Name="Dim" Default="0/1"/></LogicalChannel></DMXChannel>
     <DMXChannel Offset="2" Default="0/1"><LogicalChannel Attribute="Gobo1"><ChannelFunction DMXFrom="0/1" Name="Gobo 1" Default="0/1"><ChannelSet Name="Open" DMXFrom="0/1"/><ChannelSet Name="Gobo A" DMXFrom="10/1"/></ChannelFunction></LogicalChannel></DMXChannel>
    </DMXChannels>
   </DMXMode>
  </DMXModes>
 </FixtureType>
</GDTF>
`;
export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000000500010d0a2db40000000049454e44ae426082', 'hex');

// A minimal rig: one dimmer (1 slot) and one RGB fixture (3 slots) on universe 1.
